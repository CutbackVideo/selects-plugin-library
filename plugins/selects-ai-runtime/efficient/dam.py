"""Adapted from DAM4SAM (Apache-2.0) for a bounded, single-object memory."""
from collections import OrderedDict, deque

import cv2
import numpy as np

MEMORY_STRIDE = 5
DRM_CAPACITY = 3
IOU_GATE = 0.8
AREA_MIN, AREA_MAX = 0.8, 1.2
HYPOTHESIS_RATIO = 0.7


def ram_indices(frame, visible, anchors, budget):
    """Pick the last visible non-anchor frame, then earlier stride-aligned frames."""
    samples = []
    nearest = next((i for i in reversed(visible) if i < frame and i not in anchors), None)
    if nearest is not None and budget:
        samples.append(nearest)
        for index in reversed(visible):
            if len(samples) >= budget:
                break
            if 0 < index < nearest and index % MEMORY_STRIDE == 0 and index not in anchors:
                samples.append(index)
    return list(reversed(samples))


def _expands(bounds, extra):
    x, y, w, h = bounds
    u, v, a, b = extra
    union_w = max(x + w, u + a) - min(x, u)
    union_h = max(y + h, v + b) - min(y, v)
    return (w * h) / (union_w * union_h) <= HYPOTHESIS_RATIO


def diverges(selected, alternative, bounds):
    """Only label components when their combined extent could pass the gate."""
    distinct = (alternative & ~selected).view(np.uint8)
    total = cv2.boundingRect(distinct)
    if not total[2] or not _expands(bounds, total):
        return False
    _, _, areas, _ = cv2.connectedComponentsWithStats(distinct, connectivity=8)
    largest = 1 + int(np.argmax(areas[1:, cv2.CC_STAT_AREA]))
    return _expands(bounds, areas[largest, :4])


def spatial_memory(spatial):
    """Keep the reference predictor's bfloat16 rounding, without requiring PyTorch."""
    bits = spatial.reshape(64, -1).T.copy().view(np.uint32)
    rounded = bits + 0x7fff + ((bits >> 16) & 1)
    return (rounded & np.uint32(0xffff0000)).view(np.float32)


class Memory:
    """One immutable seed, up to three distractor anchors and a rolling history."""

    def __init__(self, constants):
        self.constants = constants
        self.anchors = OrderedDict()
        self.visible = {}
        self.areas = deque(maxlen=10)
        self.last_anchor = -100
        self.peak = 0

    def history(self, index):
        cond = {0: self.seed, **self.anchors}
        recent = ram_indices(index, self.visible, cond, 7 - len(cond))
        memories = [(6, m) for m in cond.values()]
        memories.extend((len(recent) - 1 - j, self.visible[k]) for j, k in enumerate(recent))
        pointers = list(cond.values())
        pointers.extend(self.visible[k] for k in range(index - 1, max(0, index - 16), -1)
                        if k in self.visible and k not in cond)

        # Columns are keys, values and the real/imaginary rotary embedding.
        # The attention model accepts a variable number of memory tokens.
        count = len(memories) * 1024
        packed = np.empty((count + len(pointers) * 4, 384), np.float32)
        c = self.constants
        for j, (age, (spatial, _)) in enumerate(memories):
            row = packed[j * 1024:(j + 1) * 1024]
            row[:, :64] = spatial + (c['mempos'] + c['age'][age, 0])
            row[:, 64:128] = spatial
            row[:, 128:] = c['rope']
        tokens = np.stack([item[1] for item in pointers]).reshape(-1, 64)
        packed[count:, :64] = packed[count:, 64:128] = tokens
        packed[count:, 128:256] = 1
        packed[count:, 256:] = 0
        return packed[None]

    def update(self, index, encode, selected, masks, scores, mask, bounds):
        if not index:
            self.seed = encode(True)
            return
        if bounds[2]:
            self.visible[index] = encode(False)
            area = cv2.countNonZero(mask.view(np.uint8))
            self.areas.append(area)
            if (len(self.areas) > 1 and index - self.last_anchor > MEMORY_STRIDE
                    and AREA_MIN <= area / np.median(self.areas) <= AREA_MAX
                    and scores[selected] > IOU_GATE):
                size = mask.shape[::-1]
                if any(diverges(mask, cv2.resize(masks[j], size) > 0, bounds)
                       for j in (1, 2, 3) if j != selected):
                    self.anchors[index] = encode(True)
                    self.last_anchor = index
                    if len(self.anchors) > DRM_CAPACITY:
                        self.anchors.popitem(last=False)

        # Bound memory even during long occlusions. Never keep the raw images.
        keep = set(list(self.visible)[-4:]) | set(self.anchors)
        keep.update([k for k in self.visible if k % MEMORY_STRIDE == 0][-10:])
        for k in list(self.visible):
            if k < index - 14 and k not in keep:
                del self.visible[k]
        self.peak = max(self.peak, len(self.visible))
