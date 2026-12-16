"""Single-object EfficientTAM Ti-512. One implementation for Core ML and ONNX."""

import math
from time import monotonic

import cv2
import numpy as np

from adaptive import AdaptiveFrames
from dam import Memory, spatial_memory
from frames import streaming_frames
from visibility import Identity


def sampling(count, fps):
    # Round absolute sample times to avoid drift at fractional frame rates.
    if fps <= 12 or count <= 1:
        return range(count)
    indices = [round(i * fps / 12) for i in range(math.ceil((count - 1) * 12 / fps))]
    if indices[-1] != count - 1:
        indices.append(count - 1)
    return indices


def box_prompt(c, rect):
    corners = np.array(rect, np.float32).reshape(2, 2)
    position = (2 * ((corners * 512 + 0.5) / 512) - 1) @ c["gauss"] * (2 * np.pi)
    tokens = np.concatenate((np.sin(position), np.cos(position)), axis=1)
    return np.concatenate((tokens + c["corners"], c["pad"]))[None]


def select_mask(masks, scores, initial):
    if initial:
        # Prefer the single-mask prompt if its border is stable.
        high, low = (masks[0] > 0.05).sum(), (masks[0] > -0.05).sum()
        if not low or high / low >= 0.98:
            return 0
    return 1 + int(scores[1:].argmax())


class Predictor:
    def __init__(self, engine, rect, size):
        self.engine = engine
        self.size = size
        self.memory = Memory(engine.constants)
        self.prompt = box_prompt(engine.constants, rect)
        self.follow = np.repeat(engine.constants["pad"][None], 2, axis=1)
        self.previous = None
        self.reused = 0

    def step(self, index, pixels, final=False):
        c, run = self.engine.constants, self.engine.run
        if pixels is self.previous:
            self.reused += 1
        else:
            self.image = run("vision", pixels=pixels[None])["features"]
        self.previous = pixels
        image = self.image
        if not index:
            fused = image + c["no"].reshape(1, 256, 1, 1)
        else:
            query = image.reshape(256, -1).T + c["pos"]
            fused = run("attend", query=query[None], history=self.memory.history(index))["fused"]
        pred = run("decode", image=fused, prompts=self.follow if index else self.prompt)
        masks, scores = pred["masks"][0], pred["quality"][0]
        obj = float(pred["score"][0, 0])
        chosen = select_mask(masks, scores, not index)
        low = masks[chosen] if obj > 0 else np.full((128, 128), -1024, np.float32)
        mask = cv2.resize(low, self.size) > 0
        bounds = cv2.boundingRect(mask.view(np.uint8))

        def encode(prompt):
            high = cv2.resize(low, (512, 512))
            probability = (
                (high > 0).astype(np.float32)
                if prompt
                else 1 / (1 + np.exp(np.clip(-high, -75, 75)))
            )
            spatial = run("write", image=image, mask=(probability * 20 - 10)[None, None])["spatial"]
            pointer = pred["pointers"][0, chosen if index else 0].copy()
            if not index and obj <= 0:
                pointer = c["no_pointer"]
            return spatial_memory(spatial), pointer

        if not final:
            self.memory.update(index, encode, chosen, masks, scores, mask, bounds)
        box = None
        if bounds[2]:
            w, h = self.size
            x, y, bw, bh = bounds
            box = [x / w, y / h, (x + bw) / w, (y + bh) / h]
        quality = float(scores[1:].max() if index else scores[chosen])
        return box, obj, quality


def check_acceleration(engine):
    """Exercise all four blocks. Broken GPU kernels can silently suppress every box."""
    rect = [0.25, 0.25, 0.75, 0.75]
    pixels = np.full((3, 512, 512), -1, dtype=np.float32)
    pixels[:, 128:384, 128:384] = 1
    probe = Predictor(engine, rect, (512, 512))
    for i in range(2):
        box, _, _ = probe.step(i, pixels, final=i == 1)
        if not box or max(abs(x - y) for x, y in zip(box, rect)) > 0.05:
            raise RuntimeError("Tracking provider failed the mask check")
    engine.seconds.clear()


def track(engine, job, send):
    start = monotonic()
    n, fps = job["frameCount"], job["fps"]
    first = round(job["startSeconds"] * fps)
    ticks = sampling(n, fps)
    positions = range(first + n - 1, first - 1, -1) if job["reverse"] else range(first, first + n)
    predictor = Predictor(engine, job["rect"], (job["displayWidth"], job["displayHeight"]))
    with streaming_frames(job["path"], 512, {**job, "frameCount": first + n}) as video:
        frames = AdaptiveFrames(video.reader, 512, positions, ticks, fps, job["rect"])
        identity = Identity(video.reader, fps, n, send) if job["confirm"] else None
        for i in range(len(ticks)):
            pixels = frames[i]
            frame = frames.frame
            box, obj, quality = predictor.step(i, pixels, frame == n - 1)
            frames.observe(i, box)
            proposals = send(dict(frame=frame, box=box, confirm=bool(frame and identity)))
            if identity:
                identity.submit(frame, proposals, round(obj, 3) if i else 8, round(quality, 3))
            if frame == n - 1:
                break
        verification = identity.finish() if identity else {}
    return dict(
        samples=i + 1,
        identity=verification,
        reusedImages=predictor.reused,
        denseStart=frames.protected,
        damRecordsPeak=predictor.memory.peak,
        decodeSeconds=video.reader.seconds,
        compute=dict(engine.seconds),
        provider=engine.provider,
        wallSeconds=monotonic() - start,
    )
