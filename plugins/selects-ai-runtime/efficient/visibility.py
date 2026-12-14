"""Confirm identity on the original decoded pixels, without another video pass."""
import math
from collections import deque
from statistics import median
from time import monotonic

import cv2
import numpy as np


def center(box):
    x, y, w, h = box
    return x + .5 * w, y + .5 * h


def consistent(previous, box):
    return math.dist(center(previous), center(box)) < .56 * math.hypot(*previous[2:])


def rect(coords, w, h):
    if coords[0] < 0:
        return None
    l, t, r, d = (round(v * f) for v, f in zip(coords, (w, h, w, h)))
    l, t = min(l, w - 1), min(t, h - 1)
    return l, t, max(1, r - l), max(1, d - t)


def norm(box, w, h):
    x, y, a, c = box
    return [x / w, y / h, min(1, (x + a) / w), min(1, (y + c) / h)]


class Look:
    def __init__(self, image, box):
        self.box = box
        x, y, w, h = box
        self.small = cv2.resize(image[y:y+h, x:x+w], (16, 20), interpolation=cv2.INTER_AREA)
        blurred = cv2.GaussianBlur(self.small, (3, 3), .75)
        self.desc = cv2.resize(blurred, (6, 8), interpolation=cv2.INTER_AREA).astype(np.float32)
        # Overlapping intensity bins tolerate compression and illumination changes.
        hist = np.stack([cv2.calcHist([blurred], [i], None, [16], [0, 256]).ravel() for i in range(3)])
        self.hist = np.sqrt(cv2.GaussianBlur(hist, (5, 1), .92) / np.float32(960))
        self.mean = self.desc.mean(axis=(0, 1))
        self.std = float(self.desc.std(axis=(0, 1)).mean())

    def compare(self, other):
        histogram = float((self.hist * other.hist).sum())
        spatial = np.abs(self.desc - other.desc).mean()
        delta = self.mean - other.mean
        color = np.abs(delta - delta.mean()).mean()
        return min(1., .5 * histogram + .3 * math.exp(-spatial / 56) + .2 * math.exp(-color / 18))

    def opponent(self):
        pixels = self.desc.reshape(-1, 3)
        return pixels - pixels.mean(axis=1, keepdims=True)

    def signature(self):
        colors = self.opponent()
        strength = np.linalg.norm(colors, axis=1)
        return colors[strength >= np.quantile(strength, .75)].mean(axis=0)

    def presence(self, signature):
        strength = np.linalg.norm(signature)
        if strength < 23:
            return 1.
        score = np.quantile(self.opponent() @ signature, .86) / strength**2
        return float(np.clip(score, 0, 1))


def channels(image):
    a = image.astype(np.float32)
    lum = a.mean(axis=2, keepdims=True)
    return np.concatenate((a - lum, lum * .5), axis=2)


def extent(im, box, refs, sig):
    # A narrow seed may have shown only a fragment. Include adjacent matching pixels.
    x, y, w, h = box
    if w >= .4 * h or np.linalg.norm(sig) < 24:
        return box
    start = max(0, x - round(h * .30))
    region = im[y:y+h, start:x+w+round(h * .30)].astype(np.float32)
    chroma = region - region.mean(axis=2, keepdims=True)
    projection = chroma @ sig
    similarity = projection / (np.linalg.norm(chroma, axis=2) * np.linalg.norm(sig) + 1e-4)
    mask = (similarity > .88) & (projection > .58 * np.dot(sig, sig))
    hits = mask.mean(axis=0) > .18
    left = right = x - start + w // 2
    if right >= len(hits) or not hits[right]:
        return box
    while left and hits[left - 1]:
        left -= 1
    while right < len(hits) and hits[right]:
        right += 1
    if not .75 * w <= right - left <= .66 * h:
        return box
    width = max(w, right - left)
    height = max(h, max(a.box[3] for a in refs))
    return (max(0, round(start + (left + right - width) * .5)),
            max(0, round(y + (h - height) * .5)), width, height)


def third(image):
    return cv2.resize(image, None, fx=1/3, fy=1/3, interpolation=cv2.INTER_AREA)


def locate(features, overview, template):
    # Only the search for the peak runs at lower resolution. Measure its
    # score and pixel position on the original grid, with two cells of slack.
    x = y = 0
    if overview is not None:
        coarse = cv2.matchTemplate(overview, third(template), cv2.TM_CCOEFF_NORMED)
        _, _, _, (col, row) = cv2.minMaxLoc(coarse)
        x, y = max(0, 3 * col - 6), max(0, 3 * row - 6)
        h, w = template.shape[:2]
        features = features[y:y+h+12, x:x+w+12]
    scores = cv2.matchTemplate(features, template, cv2.TM_CCOEFF_NORMED)
    _, peak, _, (col, row) = cv2.minMaxLoc(scores)
    return peak, x + col, y + row


def search(im, refs, last, age, sig, continuing):
    cx, cy = center(last)
    radius = min(190, int(max(last[2:]) * (1.15 + .024 * min(age, 45))))
    x, y = max(0, int(cx - radius)), max(0, int(cy - radius))
    roi = im[y:int(cy+radius), x:int(cx+radius)]
    if min(roi.shape[:2]) < 12:
        return None
    strong = np.linalg.norm(sig) >= 24
    min_peak, min_match = ((.63, .61) if continuing else (.70, .65)) if strong else (.84, .83)
    best, answer = 0., None
    features = overview = None
    for ref in refs[:1] + refs[-2:-1]:
        w, h = ref.box[2:]
        if min(w, h) < 5 or max(w, h) > 160 or ref.std < 10:
            continue
        for scale in ((1., 1.6) if w < .4 * h else (1.,)):
            width = round(w * scale)
            if roi.shape[0] < h or roi.shape[1] < width:
                continue
            if features is None:
                features = channels(roi)
                if min(roi.shape[:2]) >= 96:
                    overview = third(features)
            template = channels(cv2.resize(ref.small, (width, h)))
            peak, l, t = locate(features, overview, template)
            if peak < min_peak:
                continue
            cand = x + l, y + t, width, h
            appearance = Look(im, cand)
            score = appearance.compare(ref)
            if score < min_match or appearance.presence(sig) < .72:
                continue
            quality = .77 * peak + .23 * score + .02 * (scale > 1.)
            if quality > best:
                best, answer = quality, cand
    return extent(im, answer, refs, sig) if answer else None


class Identity:
    """Only the decoder thread touches pixels and the appearance history."""

    def __init__(self, reader, fps, count, send):
        # Use the existing single-threaded decoder queue. At most two
        # sampling intervals are live, regardless of the clip length.
        reader.retained = deque()
        self.reader = reader
        self.fps = fps
        self.count = count
        self.pending = None
        self.previous = None
        self.bank = deque(maxlen=4)
        self.areas = deque(maxlen=14)
        self.init = deque(maxlen=12)
        self.ready = False
        self.early = self.candidate = None
        self.locked = True
        self.fail = self.age = self.no_box = 0
        self.send = send
        self.processed = self.corrections = 0
        self.seconds = 0.
        # Only the next observation can change the preceding decision. A
        # potential brief confidence dip waits at most 0.13 s before release.
        self.decision = ('pass', None)
        self.min_gap = max(2, round(.13 * fps))
        self.dip = []
        self.in_gap = False

    def _drain(self):
        # Only the inference thread writes to the socket.
        edits = self.pending.result()
        if edits:
            self.send({'edits': edits})
            self.corrections += len(edits)

    def submit(self, frame, proposals, score, quality):
        # Drain the previous interval before queuing another. This also
        # propagates any decoder-side exception to the tracking request.
        if self.pending is not None:
            self._drain()
        if self.previous is not None:
            self.pending = self.reader.executor.submit(
                self.interval, self.previous, frame, proposals, score, quality)
        self.previous = frame, score, quality

    def interval(self, prev, frame, boxes, score, quality):
        start = monotonic()
        first, a, q = prev
        end = frame + (frame == self.count - 1)
        if len(boxes) != 4 * (end - first) or self.processed != first:
            raise ValueError('Invalid visibility interval')
        edits = []
        for j, i in enumerate(range(first, end)):
            im = self.reader.retained.popleft()
            h, w = im.shape[:2]
            b = rect(boxes[j*4:j*4+4], w, h)
            alpha = score if i == frame else a + (score - a) / (frame - first) * j
            confidence = quality if i == frame else q + (quality - q) / (frame - first) * j
            decision = self.observe(i, im, b, alpha, confidence)
            if i:
                self._commit(i - 1, edits)
            self.decision = decision
        if end == self.count:
            self._commit(end - 1, edits)
        self.processed = end
        self.seconds += monotonic() - start
        return edits

    def _commit(self, frame, edits):
        tag, box = self.decision
        if tag in ('hide', 'missing'):
            # A missing proposal is already blank. It also confirms that
            # any adjacent hidden proposals belong to a real gap.
            if tag == 'hide':
                self.dip.append([frame, None])
            if self.in_gap or tag == 'missing' or len(self.dip) >= self.min_gap:
                self.in_gap = True
                edits.extend(self.dip)
                self.dip.clear()
        else:
            self.in_gap = False
            self.dip.clear()
            if tag == 'search':
                edits.append([frame, box])

    def observe(self, i, im, b, alpha, q):
        p = Look(im, b) if b else None
        if i == 0:
            self.seed, self.last, self.sig = p, b, p.signature()
            self.areas.append(b[2] * b[3])
            return 'pass', None
        refs = [self.seed, *self.bank]
        self.no_box = 0 if b else self.no_box + 1
        ratio = b[2] * b[3] / median(self.areas) if b else 0.
        scores = [p.compare(ref) for ref in refs] if b else [0.]
        sim, match = max(scores), max(scores[:3])
        presence = p.presence(self.sig) if b else 0.
        if not self.ready:
            self.init.append(alpha > 5 and q > .68 and sim > .78)
            self.ready = len(self.init) >= round(self.fps * .4) and sum(self.init) >= 10

        weak = alpha < 5.5 or q < .67
        suspect = not b or (self.ready and (
            (presence < .37 and (weak or ratio < .85)) or
            (weak and (ratio < .37 or (match < .76 and ratio < .8))) or
            (q < .71 and match < .79 and ratio < .78) or
            (sim < .59 and alpha < 6.5) or (q < .24 and alpha < 1)))
        if self.locked and not suspect:
            self.fail = 0
            size_ok = ratio < 1.6 or (i < self.fps * .4 and ratio < 3.5 and sim > .85)
            if ratio > .66 and size_ok and q > .68 and sim > .76 and presence > .57:
                self.last = b
                self.areas.append(b[2] * b[3])
                self.early = self.early or p
                if i % 4 == 1:
                    self.bank.append(p)
            return 'pass', None
        if self.locked:
            self.fail += 1
            if b and self.fail < 2 and alpha >= 1:
                return 'pass', None
            if self.fail >= 2:
                self.decision = 'hide', None
            self.locked, self.age, self.candidate = False, 0, None

        self.age += 1
        kind = 'verify'
        result = None
        if not self.ready and b and sim >= .60:
            result = b
        elif b and presence >= .6 and (
                (alpha >= 5 and q > .66 and sim > .64 and ratio > .16) or
                (ratio > .54 and match >= .80 and q > .47) or (ratio > .41 and sim > .87) or
                (alpha > 3.5 and q > .67 and sim > .77 and ratio > .28) or
                (ratio > .32 and sim > .84 and q >= .55 and alpha > 3)):
            result = b
        continuing = self.decision[0] == 'search'
        # A candidate at the two-second limit still needs a second sighting.
        deadline = 2 * self.fps + (1 if self.candidate is not None else 0)
        if result is None and self.ready and self.no_box >= 4 and (self.age <= deadline or continuing):
            kind = 'search'
            result = search(im, [self.early, *refs] if self.early else refs,
                            self.last, self.age, self.sig, continuing)
        hidden = ('hide' if b else 'missing', None)
        if result is None:
            self.candidate = None
            return hidden
        # Require two nearby observations before showing the box again.
        prior = self.candidate
        self.candidate = result, kind
        if not prior or not consistent(prior[0], result):
            return hidden
        h, w = im.shape[:2]
        self.decision = prior[1], norm(prior[0], w, h) if prior[1] == 'search' else None
        self.last = result
        if kind == 'verify':
            self.locked, self.fail, self.candidate = True, 0, None
            return 'pass', None
        return 'search', norm(result, w, h)

    def finish(self):
        if self.pending is None:
            raise ValueError('Missing verification interval')
        self._drain()
        if self.processed != self.count or self.reader.retained:
            raise ValueError('Incomplete visibility pass')
        return dict(corrections=self.corrections, seconds=self.seconds,
                    peak=self.reader.peak_retained)
