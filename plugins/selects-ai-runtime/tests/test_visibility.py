"""Tests for the optional forward visibility pass. Run with the offline pack."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'efficient'))
from frames import ClipReader
from visibility import Identity, channels, locate, third


class VisibilityTests(unittest.TestCase):
    def setUp(self):
        cv2.setNumThreads(2)
        self.executor = ThreadPoolExecutor(max_workers=1)
        self.edits = []

        def collect(message):
            self.edits.extend(message['edits'])

        self.send = collect
        self.addCleanup(self.executor.shutdown)

    def make_reader(self):
        spawn = patch('frames.subprocess.Popen')
        self.addCleanup(spawn.stop)
        self.open = spawn.start()
        self.pipe = self.open.return_value.stdout
        self.pipe.read.return_value = bytes([10, 170, 30]) * 256
        spec = dict(displayWidth=16, displayHeight=16, frameCount=264, fps=30, ffmpeg='/app/ffmpeg')
        reader = ClipReader('test clip.mp4', spec, self.executor)
        self.addCleanup(reader.close)
        return reader

    def test_nonzero_start_and_prefetch_do_not_retain_the_whole_clip(self):
        reader = self.make_reader()
        identity = Identity(reader, 30, 240, self.send)
        ticks = [*range(0, 239, 13), 239]
        future = self.executor.submit(reader.read, 24)
        first = 0
        for i, frame in enumerate(ticks):
            future.result()
            if frame != 239:
                future = self.executor.submit(reader.read, 24 + ticks[i + 1])
            n = frame - first + int(frame == 239)
            identity.submit(frame, [0., 0., 1., 1.] * n, 7, .9)
            first = frame
        result = identity.finish()
        self.open.assert_called_once()
        cmd = self.open.call_args.args[0]
        self.assertEqual(cmd[0], '/app/ffmpeg')
        self.assertEqual(cmd[cmd.index('-ss') + 1], '0.8')
        # The queue limit belongs to the raw video output, not the compressed input.
        queue = cmd.index('-thread_queue_size')
        self.assertGreater(queue, cmd.index('-i'))
        self.assertEqual(cmd[queue + 1], '1')
        self.assertEqual(self.pipe.read.call_count, 240)
        self.assertEqual(self.edits, [])
        self.assertNotIn('edits', result)
        self.assertNotIn('state', result)
        self.assertEqual(identity.processed, 240)
        self.assertLessEqual(result['peak'], 27)
        self.assertFalse(reader.retained)

    def test_default_path_streams_without_retaining_skipped_frames(self):
        reader = self.make_reader()
        for i in (5, 18, 27):
            reader.read(i)
        self.open.assert_called_once()
        self.assertEqual(self.pipe.read.call_count, 23)
        self.assertIsNone(reader.retained)

    def test_hide_distractor_and_require_two_matching_observations(self):
        reader = SimpleNamespace(executor=self.executor, peak_retained=0)
        identity = Identity(reader, 30, 23, self.send)
        target = np.full((18, 16, 3), (15, 215, 12), np.uint8)
        other = np.full_like(target, (210, 0, 0))
        for j in range(23):
            reader.retained.append(other if 15 <= j < 21 and j != 17 else target)
        # Frame 17 looks right but cannot restore the track on its own.
        full = [0., 0., 1., 1.]
        boxes = full * 14 + [-1.] * 4 + full * 8
        identity.submit(0, None, 8, .9)
        identity.submit(12, boxes[:48], 7, .9)
        identity.submit(22, boxes[48:], 7, .9)
        result = identity.finish()
        self.assertEqual(result['corrections'], 6)
        self.assertEqual(self.edits, [[i, None] for i in range(15, 21)])

    def test_missing_frame_is_not_filled_during_a_short_dip(self):
        reader = SimpleNamespace(executor=self.executor, peak_retained=0)
        identity = Identity(reader, 24, 4, self.send)
        reader.retained.extend([np.full((20, 22, 3), 50, np.uint8)] * 4)
        full = [0., 0., 1., 1.]
        identity.submit(0, None, 8, .95)
        identity.submit(3, full + [-1.] * 4 + full * 2, 8, .95)
        self.assertEqual(identity.finish()['corrections'], 0)
        self.assertEqual(self.edits, [])

    def test_candidate_on_last_search_frame_gets_one_confirmation(self):
        target = np.zeros((112, 112, 3), np.uint8)
        patch = np.random.default_rng(7).integers(0, 256, (5, 4, 3), np.uint8)
        target[32:72, 40:72] = cv2.resize(cv2.resize(patch, (16, 20)), (32, 40))
        empty = np.zeros_like(target)
        initial = [40/112, 32/112, 72/112, 72/112] * 15
        for fps in (24, 29.97, 30):
            for offset in (-1, 0, 1):
                with self.subTest(fps=fps, offset=offset):
                    self.edits.clear()
                    first = 14 + int(2 * fps) + offset
                    count = first + 6
                    reader = SimpleNamespace(executor=self.executor, peak_retained=0)
                    identity = Identity(reader, fps, count, self.send)
                    reader.retained.extend([target] * 15 + [empty] * (first - 15) + [target] * 6)
                    boxes = initial + [-1.] * (4 * (count - 15))
                    identity.submit(0, None, 8, .95)
                    identity.submit(14, boxes[:56], 8, .95)
                    identity.submit(first + 1, boxes[56:4*(first+1)], -4, .1)
                    identity.submit(count - 1, boxes[4*(first+1):], -4, .1)
                    identity.finish()
                    shown = [i for i, box in self.edits if box is not None]
                    self.assertEqual(shown, list(range(first, count)) if offset <= 0 else [])

    def test_peak_is_scored_on_original_pixels_at_the_border(self):
        rng = np.random.default_rng(188)
        im = rng.integers(0, 255, size=(135, 171, 3), dtype=np.uint8)
        data = channels(im)
        for x, y in ((0, 0), (92, 65), (150, 99)):
            patch = data[y:y+36, x:x+21]
            peak, l, t = locate(data, third(data), patch)
            self.assertEqual((l, t), (x, y))
            self.assertGreater(peak, .999)

    def test_reject_invalid_reply_before_applying_edits(self):
        reader = SimpleNamespace(executor=self.executor, peak_retained=0)
        identity = Identity(reader, 30, 3, self.send)
        identity.submit(0, None, 8, .9)
        identity.submit(2, [0, 0, 1, 1], 8, .9)
        with self.assertRaisesRegex(ValueError, 'interval'):
            identity.finish()


if __name__ == '__main__':
    unittest.main()
