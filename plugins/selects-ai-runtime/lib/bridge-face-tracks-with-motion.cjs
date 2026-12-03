"use strict";
const { faceBoxOverlap } = require("./face-appearances.cjs");
const {
  faceCenterDistance,
  trackFaceMotion,
  trackFaceMotionPair,
} = require("./face-motion-track.cjs");
const MAX_GAP_SECONDS = 1.08;
const MAX_GAP_STEPS = 64;
const MIN_ANCHOR_FRAMES = 4;
const MAX_CANDIDATES = 64;
const CONCURRENT_GAPS = 3;
function nearbyAnchor(a, b) {
  return [0, 1].every((axis) => {
    const sizeA = a[axis + 2] - a[axis];
    const sizeB = b[axis + 2] - b[axis];
    const centerDistance =
      Math.abs(a[axis + 2] + a[axis] - b[axis + 2] - b[axis]) / 2;
    return (
      sizeB >= sizeA * 0.55 &&
      sizeB <= sizeA * 1.8 &&
      centerDistance <= (sizeA + sizeB) / 2
    );
  });
}
function findCandidates(tracks, fps) {
  const identityCounts = new Map();
  for (const track of tracks) {
    identityCounts.set(
      track.person,
      (identityCounts.get(track.person) ?? 0) + 1,
    );
  }
  const eligible = tracks.filter(
    (track) => track.boxes.length >= MIN_ANCHOR_FRAMES,
  );
  if (eligible.length < 2) return [];
  const byStart = new Map();
  for (const track of eligible) {
    const startsHere = byStart.get(track.first);
    if (startsHere) startsHere.push(track);
    else byStart.set(track.first, [track]);
  }
  const candidates = [];
  const byBefore = new Map();
  const incoming = new Map();
  const maxSteps = Math.min(
    MAX_GAP_STEPS,
    Math.floor(fps * MAX_GAP_SECONDS + 1e-6),
  );
  for (const before of eligible) {
    const start = before.first + before.boxes.length - 1;
    const anchor = before.boxes[before.boxes.length - 1];
    for (let frame = start + 2; frame <= start + maxSteps; frame++) {
      for (const after of byStart.get(frame) ?? []) {
        if (
          before.person !== after.person &&
          (identityCounts.get(before.person) !== 1 ||
            identityCounts.get(after.person) !== 1)
        )
          continue;
        if (!nearbyAnchor(anchor, after.boxes[0])) continue;
        const candidate = { before, after, start };
        if (candidates.length <= MAX_CANDIDATES) candidates.push(candidate);
        byBefore.set(before, byBefore.has(before) ? null : candidate);
        incoming.set(after, (incoming.get(after) ?? 0) + 1);
      }
    }
  }
  if (candidates.length <= MAX_CANDIDATES) return candidates;
  // In a crowd, spend tracking work on pairs whose endpoints have no other
  // plausible match. Count every plausible pair before choosing the work.
  return [...byBefore.values()]
    .filter(
      (candidate) => candidate !== null && incoming.get(candidate.after) === 1,
    )
    .sort(
      (a, b) =>
        Math.min(b.before.boxes.length, b.after.boxes.length) -
          Math.min(a.before.boxes.length, a.after.boxes.length) ||
        a.after.first - a.start - (b.after.first - b.start),
    )
    .slice(0, MAX_CANDIDATES);
}
async function confirmFaceMotion(
  gap,
  source,
  trackRegion,
  signal,
  observedAt,
  movingProfile = false,
) {
  const { first, last, left, right } = gap;
  const observedCoverage = movingProfile === "observed-coverage";
  const allowReview = !!movingProfile;
  const frameCount = last - first + 1;
  const [forward, reverse] = await trackFaceMotionPair(
    source,
    () =>
      trackFaceMotion(
        source,
        { frame: first, box: left },
        last,
        trackRegion,
        signal,
      ),
    () =>
      trackFaceMotion(
        source,
        { frame: last, box: right },
        first,
        trackRegion,
        signal,
      ),
    (trace) => trace?.isComplete(allowReview),
  );
  if (!reverse?.isComplete(allowReview)) return;
  let overlapTotal = 0;
  const boxes = [];
  for (let i = 0; i < frameCount; i++) {
    const a = forward.boxAt(i);
    const b = reverse.boxAt(frameCount - i - 1);
    const overlap = faceBoxOverlap(a, b);
    if (
      !(overlap >= (observedCoverage ? 0.4 : movingProfile ? 0.45 : 0.55)) ||
      (movingProfile &&
        faceCenterDistance(a, b) > (observedCoverage ? 0.22 : 0.25))
    )
      return;
    overlapTotal += overlap;
    if (i === 0 || i === frameCount - 1) continue;
    if (
      observedAt(first + i).some((observed) =>
        movingProfile
          ? Math.min(
              faceCenterDistance(a, observed),
              faceCenterDistance(b, observed),
            ) < 0.45
          : Math.max(
              faceBoxOverlap(a, observed),
              faceBoxOverlap(b, observed),
            ) >= 0.2,
      )
    )
      return;
    const fraction = i / (frameCount - 1);
    boxes.push(
      a.map((value, axis) =>
        Math.max(0, Math.min(1, value + (b[axis] - value) * fraction)),
      ),
    );
  }
  return overlapTotal / frameCount >=
    (observedCoverage ? 0.52 : movingProfile ? 0.62 : 0.72)
    ? boxes
    : undefined;
}
async function confirmGap(gap, tracks, source, trackRegion, signal) {
  const { before, after, start } = gap;
  const boxes = await confirmFaceMotion(
    {
      first: start,
      last: after.first,
      left: before.boxes.at(-1),
      right: after.boxes[0],
    },
    source,
    trackRegion,
    signal,
    (frame) =>
      tracks.flatMap((track) => {
        const observed = track.boxes[frame - track.first];
        return observed ? [observed] : [];
      }),
  );
  return boxes ? { ...gap, boxes } : undefined;
}
function overlapsAnotherGap(gap, other) {
  return (
    gap !== other &&
    gap.boxes.some((box, i) => {
      const competingBox = other.boxes[gap.start + i - other.start];
      return competingBox && faceBoxOverlap(box, competingBox) >= 0.2;
    })
  );
}
async function bridgeFaceTracksWithMotion(
  tracks,
  source,
  trackRegion,
  signal,
  confirmsIdentity,
) {
  const coverageOnly = [];
  const candidates = findCandidates(tracks, source.fps);
  if (!candidates.length) return { appearances: tracks, coverageOnly };
  const byCandidate = new Array(candidates.length);
  let nextCandidate = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(CONCURRENT_GAPS, candidates.length) },
      async () => {
        while (nextCandidate < candidates.length) {
          signal.throwIfAborted();
          const index = nextCandidate++;
          try {
            byCandidate[index] = await confirmGap(
              candidates[index],
              tracks,
              source,
              trackRegion,
              signal,
            );
          } catch {
            signal.throwIfAborted();
            // A failed motion check supplies no evidence for joining the cards.
          }
        }
      },
    ),
  );
  signal.throwIfAborted();
  const confirmed = byCandidate.filter(Boolean);
  const incoming = new Map();
  const outgoing = new Map();
  for (const { before, after } of confirmed) {
    incoming.set(after, (incoming.get(after) ?? 0) + 1);
    outgoing.set(before, (outgoing.get(before) ?? 0) + 1);
  }
  const links = new Map();
  const continued = new Set();
  for (const gap of confirmed) {
    if (incoming.get(gap.after) !== 1 || outgoing.get(gap.before) !== 1)
      continue;
    if (confirmed.some((other) => overlapsAnotherGap(gap, other))) continue;
    if (!confirmsIdentity(gap.before, gap.after)) {
      coverageOnly.push({ first: gap.start + 1, boxes: gap.boxes });
      continue;
    }
    links.set(gap.before, gap);
    continued.add(gap.after);
  }
  if (!links.size) return { appearances: tracks, coverageOnly };
  const appearances = tracks.flatMap((track) => {
    if (continued.has(track)) return [];
    if (!links.has(track)) return [track];
    const boxes = [...track.boxes];
    for (let gap = links.get(track); gap; gap = links.get(gap.after)) {
      boxes.push(...gap.boxes, ...gap.after.boxes);
    }
    return [{ ...track, boxes }];
  });
  return { appearances, coverageOnly };
}

module.exports = { confirmFaceMotion, bridgeFaceTracksWithMotion };
