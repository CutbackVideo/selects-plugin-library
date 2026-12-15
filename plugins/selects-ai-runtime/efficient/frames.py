from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import subprocess
from time import monotonic

import cv2
import numpy as np
from PIL import Image
import torch


class ClipReader:
    def __init__(self, source, spec, executor):
        self.executor = executor
        self.source = source
        self.spec = spec
        self.process = None
        self.frame_shape = (spec['displayHeight'], spec['displayWidth'])
        self.position = 0
        self.seconds = 0.0
        self.peak_cached = 0
        self.retained = None
        self.peak_retained = 0
        self.mean = torch.tensor((.485, .456, .406))[:, None, None]
        self.std = torch.tensor((.229, .224, .225))[:, None, None]

    def close(self):
        if self.process is None:
            return
        process, self.process = self.process, None
        process.stdout.close()
        process.terminate()
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()

    def seek(self, index):
        self.close()
        h, w = self.frame_shape
        # Match OpenCV's BGR conversion even for sources tagged BT.709.
        # CFR input is already aligned to the source frame grid by the host.
        self.process = subprocess.Popen([
            self.spec['ffmpeg'], '-nostdin', '-v', 'error', '-threads', '2', '-filter_threads', '1',
            '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,webm,avi,mpegts,mxf',
            '-ss', str(index / self.spec['fps']), '-i', self.source, '-map', '0:v:0',
            '-frames:v', str(self.spec['frameCount'] - index), '-fps_mode', 'passthrough',
            '-vf', f'scale={w}:{h}:in_color_matrix=bt601', '-pix_fmt', 'bgr24',
            # Limit queued full-size BGR packets while inference reads from the pipe.
            '-threads:v', '1', '-thread_queue_size', '1', '-f', 'rawvideo', 'pipe:1',
        ], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.position = index

    def read(self, index):
        started = monotonic()
        if self.process is None or index < self.position or index - self.position > 240:
            self.seek(index)
        h, w = self.frame_shape
        size = h * w * 3
        while self.position <= index:
            raw = self.process.stdout.read(size)
            if len(raw) != size:
                raise RuntimeError(f'Incomplete FFmpeg frame {self.position}')
            self.position += 1
            if self.retained is None and self.position <= index:
                continue
            frame = np.frombuffer(raw, np.uint8).reshape(h, w, 3)
            if self.retained is not None:
                self.retained.append(frame)
                self.peak_retained = max(self.peak_retained, len(self.retained))
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        self.seconds += monotonic() - started
        return rgb


class FrameView:
    reverse_batch_size = 8

    def __init__(self, reader, image_size, indices):
        self.reader = reader
        self.frame_shape = reader.frame_shape
        self.image_size = image_size
        self.indices = indices
        self.reversed = len(indices) > 1 and indices[0] > indices[-1]
        self.cache = {}
        self.pending = None
        self.previous_pixels = None
        self.previous_input = None
        self.delivered = None
        self.repeats = 0

    def reuse_identical(self, index):
        # Only inspect the one prefetched tensor. Identity implies a byte-for-byte
        # comparison succeeded on the decoder thread before normalization.
        if self.pending is None or self.pending[0] != index:
            return False
        if self.pending[1].result() is not self.delivered:
            return False
        self[index]  # advance prefetch even though the encoder can be skipped
        self.repeats += 1
        return True

    def __len__(self):
        return len(self.indices)

    def select(self, positions):
        return FrameView(self.reader, self.image_size, tuple(self.indices[i] for i in positions))

    def __getitem__(self, index):
        if not 0 <= index < len(self):
            raise IndexError(index)
        # The decoder belongs to one thread. Only one future frame can be
        # queued, even when revisiting a frame or seeking in reverse.
        if self.pending is not None:
            expected, future = self.pending
            self.pending = None
            prepared = future.result()
        else:
            expected = None
        if expected != index:
            prepared = self.reader.executor.submit(self._prepare, index).result()
        next_index = self.next_sample(index)
        if next_index is not None:
            self.pending = index + 1, self.reader.executor.submit(self._prepare, next_index)
        self.delivered = prepared
        return prepared

    def next_sample(self, index):
        return index + 1 if index + 1 < len(self) else None

    @torch.inference_mode()
    def _prepare(self, index):
        if index not in self.cache:
            self.cache.clear()
            end = min(len(self), index + self.reverse_batch_size) if self.reversed else index + 1
            # Decode each reverse batch in chronological order, then hand frames to DAM in reverse order.
            for i in reversed(range(index, end)):
                self.cache[i] = self.reader.read(self.indices[i])
            self.reader.peak_cached = max(self.reader.peak_cached, len(self.cache))
        pixels = Image.fromarray(self.cache[index]).resize((self.image_size, self.image_size))
        pixels = np.array(pixels)
        if self.previous_pixels is not None and np.array_equal(pixels, self.previous_pixels):
            return self.previous_input
        self.previous_pixels = pixels
        data = torch.from_numpy(pixels).permute(2, 0, 1).float().mul_(1 / 255)
        self.previous_input = (data - self.reader.mean) / self.reader.std
        return self.previous_input


@contextmanager
def streaming_frames(source, image_size, spec):
    executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix='tracker-frames')
    reader = ClipReader(source, spec, executor)
    try:
        with executor:
            yield FrameView(reader, image_size, range(spec['frameCount']))
    finally:
        reader.close()
