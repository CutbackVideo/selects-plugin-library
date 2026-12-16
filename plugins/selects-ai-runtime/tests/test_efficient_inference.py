from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'efficient'))
from dam import Memory, diverges, spatial_memory
from frames import FrameView, streaming_frames
from adaptive import AdaptiveFrames
from inference import sampling


class InferenceTests(unittest.TestCase):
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
            initial = frames[0]
            for i, frame in enumerate(ticks):
                if i:
                    self.assertIs(frames[i], initial)
                self.assertEqual(frames.frame, frame)
                box = [278/640, 83/360, 439/640, 207/360] if i else [265/640, 85/360, 419/640, 208/360]
                frames.observe(i, box)
            self.assertTrue(frames.protected)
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

    def test_memory_fits_the_export_and_keeps_seed_and_recent_pointers(self):
        constants = dict(mempos=0, age=np.zeros((7, 1, 64)), rope=np.zeros((1024, 256)))
        memory = Memory(constants)
        spatial = np.zeros((1024, 64), dtype=np.float32)

        def record(index):
            return spatial, np.full(256, index, dtype=np.float32)

        memory.seed = record(0)
        self.assertEqual(memory.history(1).shape, (1, 1028, 384))
        for index in range(1, 40):
            memory.visible[index] = record(index)
        for index in (1, 7, 13):
            memory.anchors[index] = memory.visible[index]
        packed = memory.history(40)
        # Seven spatial records, the seed, three anchors and 15 recent pointers.
        self.assertEqual(packed.shape, (1, 7 * 1024 + 19 * 4, 384))
        self.assertLessEqual(packed.shape[1], 7264)
        rows = packed[0, 7 * 1024:]
        self.assertTrue(np.array_equal(rows[::4, 0], [0, 1, 7, 13, *range(39, 24, -1)]))
        self.assertTrue(np.array_equal(rows[:, :64], rows[:, 64:128]))
        self.assertTrue((rows[:, 128:256] == 1).all())
        self.assertFalse(rows[:, 256:].any())

    def test_spatial_memory_rounds_ties_to_even_without_modifying_inputs(self):
        # IEEE bfloat16 has seven explicit fractional bits.
        samples = np.array([1, 1 + 1/256, 1 + 3/256, -1 - 3/256], dtype=np.float32)
        features = np.tile(samples, (64, 1))
        rounded = spatial_memory(features)
        self.assertTrue(np.array_equal(rounded[:, 0], [1, 1, 1 + 1/64, -1 - 1/64]))
        self.assertTrue(np.array_equal(features[0], samples))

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
    unittest.main()
