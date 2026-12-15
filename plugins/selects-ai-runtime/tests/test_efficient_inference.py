"""Run with the offline EfficientTAM pack's python3.12 -IB."""
import copy
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
import numpy as np
import torch
from efficient_track_anything.modeling.sam.transformer import RoPEAttention

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'efficient'))
from attention import MemoryProjections, install_cross_attention
from dam import diverges
from frames import FrameView, streaming_frames
from adaptive import AdaptiveFrames
from inference import sampling


class InferenceTests(unittest.TestCase):
    @torch.inference_mode()
    def test_cached_attention_matches_fresh_projections(self):
        torch.manual_seed(0)
        reference = RoPEAttention(embedding_dim=16, num_heads=1, kv_in_dim=8,
                                  rope_k_repeat=True, feat_sizes=(4, 4)).eval()
        attention = copy.deepcopy(reference)
        model = SimpleNamespace(num_maskmem=3, max_obj_ptrs_in_encoder=4, hidden_dim=16, mem_dim=8,
                                memory_attention=SimpleNamespace(layers=[
                                    SimpleNamespace(cross_attn_image=attention)]),
                                projections=MemoryProjections())
        install_cross_attention(model, 8)
        a, b, c = [torch.randn(1, 16, 8) for _ in range(3)]
        sequences = [
            ([(2, a)], 2, 0),
            ([(2, a), (0, b)], 4, 1),
            ([(2, a), (0, b)], 2, 2),
            ([(2, a), (1, b), (0, c)], 6, 1),
            ([(2, c), (0, b)], 2, 0),
        ]
        buffers = None
        for memory, pointers, expected_prefix in sequences:
            model.projections.advance(memory)
            self.assertEqual(model.projections.prefix, expected_prefix)
            query = torch.randn(1, 16, 16)
            # Pointer values change even if every spatial frame stays the same.
            tail = torch.randn(1, pointers, 8)
            key = torch.cat([x + age for age, x in memory] + [tail], 1)
            value = torch.cat([x for _, x in memory] + [tail], 1)
            actual = attention(query, key, value, num_k_exclude_rope=pointers)
            expected = reference(query, key, value, num_k_exclude_rope=pointers)
            torch.testing.assert_close(actual, expected)
            if buffers is not None:
                self.assertIs(buffers, model.projections.buffers[attention])
            buffers = model.projections.buffers[attention]

    @torch.inference_mode()
    def test_full_history_uses_wider_tiles_without_dropping_keys(self):
        torch.manual_seed(42)
        reference = RoPEAttention(embedding_dim=16, num_heads=1, kv_in_dim=8,
                                  rope_k_repeat=True, feat_sizes=(32, 32)).eval()
        attention = copy.deepcopy(reference)
        model = SimpleNamespace(num_maskmem=3, max_obj_ptrs_in_encoder=4, hidden_dim=16, mem_dim=8,
                                memory_attention=SimpleNamespace(layers=[
                                    SimpleNamespace(cross_attn_image=attention)]),
                                projections=MemoryProjections())
        install_cross_attention(model, 128)
        first = torch.randn(1, 1024, 8)
        for pointers, calls in ((2, 8), (8, 4), (10, 4), (2, 8)):
            query = torch.randn(1, 1024, 16)
            next_frame = torch.randn_like(first)
            model.projections.advance([(2, first), (0, next_frame)])
            ptr = torch.randn(1, pointers, 8)
            full = torch.cat([first, next_frame, ptr], 1)
            with patch('attention.scaled_dot_product_attention',
                       wraps=torch.nn.functional.scaled_dot_product_attention) as sdpa:
                actual = attention(query, full, full, num_k_exclude_rope=pointers)
                self.assertEqual(sdpa.call_count, calls)
            expected = reference(query, full, full, num_k_exclude_rope=pointers)
            torch.testing.assert_close(actual, expected)

    def test_prefetch_is_bounded_and_preserves_reverse_order(self):
        for order in (range(19), range(18, -1, -1)):
            calls = []
            def read(index):
                calls.append((index, threading.get_ident()))
                return np.full((4, 4, 3), index, np.uint8)
            with ThreadPoolExecutor(max_workers=1) as executor:
                reader = SimpleNamespace(frame_shape=(4, 4), executor=executor, mean=0,
                                         std=1, peak_cached=0, read=read)
                view = FrameView(reader, 4, order)
                for i, frame in enumerate(order):
                    self.assertEqual(round(float(view[i][0, 0, 0]) * 255), frame)
                    self.assertLessEqual(len(calls), i + 1 + (8 if view.reversed else 1))
                self.assertIsNone(view.pending)
            self.assertEqual(sorted(x for x, _ in calls), list(range(19)))
            self.assertEqual(len(set(t for _, t in calls)), 1)
            self.assertEqual(reader.peak_cached, 8 if view.reversed else 1)

    def test_adaptive_grid_preserves_endpoints_and_reverse_order(self):
        for fps in (5, 12, 24, 29.97, 60):
            for reverse in (False, True):
                ticks = sampling(42, fps)
                order = range(41, -1, -1) if reverse else range(42)
                rect = [0.1, 0.1, 0.6, 0.6]
                with ThreadPoolExecutor(max_workers=1) as executor:
                    reader = SimpleNamespace(frame_shape=(4, 4), executor=executor, mean=0,
                                             std=1, peak_cached=0,
                                             read=lambda i: np.full((4, 4, 3), i, np.uint8))
                    frames = AdaptiveFrames(reader, 4, order, ticks, fps, rect)
                    observed = []
                    for i in range(len(ticks)):
                        image = frames[i]
                        self.assertEqual(round(float(image[0, 0, 0]) * 255), order[frames.frame])
                        observed.append(frames.frame)
                        frames.observe(i, rect)
                        if frames.frame == 41:
                            break
                    self.assertIsNone(frames.pending)
                    self.assertEqual(observed, sorted(set(observed)))
                    self.assertEqual((observed[0], observed[-1]), (0, 41))
                    if fps < 12:
                        self.assertEqual(observed, list(range(42)))
                    else:
                        self.assertLess(len(observed), len(ticks))
                    self.assertLessEqual(reader.peak_cached, 8 if reverse else 1)

    def test_rapid_hand_motion_keeps_the_adaptive_schedule(self):
        # Replay the measured 640x360 masks, including the crossing in front
        # of a face. Denser sampling alone did not improve this clip's overlap.
        samples = [
            (0, 272, 74, 385, 183), (2, 266, 73, 386, 180), (5, 227, 77, 388, 181),
            (18, 360, 113, 467, 197), (22, 361, 114, 453, 185), (30, 361, 115, 450, 182),
            (38, 357, 115, 443, 181), (50, 353, 115, 439, 189), (59, 382, 127, 441, 181),
        ]
        frames = AdaptiveFrames(SimpleNamespace(frame_shape=(360, 640)), 512, range(60),
                                sampling(60, 30), 30, [.422, .2008375, .607625, .513125])
        for index, (frame, left, top, right, bottom) in enumerate(samples):
            following = frames.next_sample(index)
            self.assertEqual(frames.frame, frame)
            frames.observe(index, [left / 640, top / 360, right / 640, bottom / 360])
        self.assertIsNone(following)

    def test_otter_expansion_keeps_dense_sampling_to_the_end_even_on_repeated_images(self):
        # The second mask grew past 130% of the seed. Releasing protection
        # after two seconds lost the last 15 frames in this five-second clip.
        ticks = sampling(120, 24)
        seed = [.43125, .236111, .645312, .541667]
        with ThreadPoolExecutor(max_workers=1) as executor:
            reader = SimpleNamespace(frame_shape=(4, 4), executor=executor, mean=0,
                                     std=1, peak_cached=0, read=lambda i: np.zeros((4, 4, 3), np.uint8))
            frames = AdaptiveFrames(reader, 4, range(120), ticks, 24, seed)
            frames[0]
            for i, frame in enumerate(ticks):
                if i:
                    self.assertTrue(frames.reuse_identical(i))
                self.assertEqual(frames.frame, frame)
                box = [278/640, 83/360, 439/640, 207/360] if i else [265/640, 85/360, 419/640, 208/360]
                frames.observe(i, box)
            self.assertTrue(frames.protected)
            self.assertEqual(frames.repeats, len(ticks) - 1)
            self.assertIsNone(frames.pending)

    @patch('frames.subprocess.Popen')
    def test_abort_joins_prefetch_before_releasing_decoder(self, spawn):
        class Aborted(Exception):
            pass

        proc = spawn.return_value
        proc.stdout.read.return_value = bytes(48)

        def verify_release():
            self.assertTrue(view.pending[1].done())
            self.assertEqual(proc.stdout.read.call_count, 2)

        proc.stdout.close.side_effect = verify_release
        spec = dict(frameCount=12, displayHeight=4, displayWidth=4, fps=24, ffmpeg='/app/ffmpeg')
        with self.assertRaises(Aborted):
            with streaming_frames('unused', 4, spec) as view:
                view[0]
                raise Aborted()
        proc.stdout.close.assert_called_once()
        proc.terminate.assert_called_once()
        proc.wait.assert_called_once()

    @patch('frames.subprocess.Popen')
    def test_backward_seek_restarts_decoder_and_rejects_short_reads(self, spawn):
        proc = spawn.return_value
        proc.stdout.read.side_effect = [bytes([1, 2, 3]) * 16, bytes(47)]
        spec = dict(frameCount=12, displayHeight=4, displayWidth=4, fps=24, ffmpeg='/app/ffmpeg')
        with streaming_frames('unused', 4, spec) as view:
            self.assertEqual(view.reader.read(10)[0, 0].tolist(), [3, 2, 1])
            with self.assertRaisesRegex(RuntimeError, 'Incomplete FFmpeg frame 6'):
                view.reader.read(6)
        self.assertEqual(proc.wait.call_count, 2)
        cmd = spawn.call_args.args[0]
        self.assertEqual(cmd[cmd.index('-ss') + 1], '0.25')

    def test_dam_only_counts_largest_disconnected_region(self):
        chosen = np.zeros((32, 48), dtype=bool)
        chosen[10:20, 10:20] = True
        bounds = cv2.boundingRect(chosen.view(np.uint8))
        other = chosen.copy()
        self.assertFalse(diverges(chosen, other, bounds))
        other[11:14, 20:22] = True
        self.assertFalse(diverges(chosen, other, bounds))
        other[30, 40] = True
        self.assertFalse(diverges(chosen, other, bounds))
        other[27:31, 39:42] = True
        self.assertTrue(diverges(chosen, other, bounds))


if __name__ == '__main__':
    torch.set_num_threads(1)
    unittest.main()
