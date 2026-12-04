"use strict";
const {
  boundsForFace,
  faceTargetLaneLimit,
} = require("./face-target-graph.cjs");
const { confirmFaceMotion } = require("./bridge-face-tracks-with-motion.cjs");
const { faceCenterDistance } = require("./face-motion-track.cjs");
const {
  continueFromEarlierSightings,
} = require("./continue-from-earlier-sightings.cjs");
const { findObservedFaceGaps } = require("./observed-face-gaps.cjs");
const CONCURRENT_CHECKS = 3;
function containsFaceCenter(mask, face) {
  const [x, y, r, b] = boundsForFace(mask);
  const cx = (face[0] + face[2]) / 2;
  const cy = (face[1] + face[3]) / 2;
  // The padding on a larger foreground face can cover a separate face at its
  // edge. Preserve the background trajectory when that card is deselected.
  if (
    mask[2] - mask[0] >= 2.5 * (face[2] - face[0]) &&
    (cx < mask[0] || cx >= mask[2])
  )
    return false;
  return cx >= x && cx < r && cy >= y && cy < b;
}
function findTrajectories(detections, occupied, times) {
  const tracks = [];
  let active = [];
  for (const [frame, row] of detections.entries()) {
    const observations = row.map((hit) => ({
      ...hit,
      frame,
      covered: occupied[frame].some((box) => containsFaceCenter(box, hit.box)),
    }));
    active = active.filter(
      (t) => times[frame] - times[t.at(-1).frame] <= 0.3 + 1e-6,
    );
    const matches = active
      .flatMap((track) => {
        const last = track.at(-1);
        const earlier = track.at(-2);
        const dt = times[frame] - times[last.frame];
        const priorDt = earlier ? times[last.frame] - times[earlier.frame] : 0;
        const guess =
          earlier && priorDt > 0 && dt > 0
            ? last.box.map(
                (edge, i) =>
                  edge + (edge - earlier.box[i]) * Math.min(2, dt / priorDt),
              )
            : last.box;
        return observations.flatMap((hit) => {
          const minWidth = Math.min(
            last.box[2] - last.box[0],
            hit.box[2] - hit.box[0],
          );
          const maxWidth = Math.max(
            last.box[2] - last.box[0],
            hit.box[2] - hit.box[0],
          );
          if (minWidth < maxWidth * 0.45) return [];
          const distance = Math.min(
            faceCenterDistance(hit.box, last.box),
            faceCenterDistance(hit.box, guess) + 0.04,
          );
          return distance <= 0.45 + dt * 1.45
            ? [{ hit, track, cost: distance + dt * 1.4 }]
            : [];
        });
      })
      .sort((a, b) => a.cost - b.cost);
    const used = new Set();
    const continued = new Set();
    // These links are proposals only. No face card or effect mask is changed
    // until the two motion tracks agree with the original observations.
    for (const { hit, track } of matches) {
      if (used.has(hit) || continued.has(track)) continue;
      track.push(hit);
      used.add(hit);
      continued.add(track);
    }
    for (const hit of observations) {
      if (used.has(hit)) continue;
      const track = [hit];
      active.push(track);
      tracks.push(track);
    }
  }
  return tracks;
}
function comparableSeeds(left, right) {
  const width = Math.sqrt((left[2] - left[0]) * (right[2] - right[0]));
  const height = Math.sqrt((left[3] - left[1]) * (right[3] - right[1]));
  return [left, right].map(([x, y, r, b]) => [
    (x + r - width) / 2,
    (y + b - height) / 2,
    (x + r + width) / 2,
    (y + b + height) / 2,
  ]);
}
async function verifyObservedGap(
  candidate,
  times,
  source,
  trackRegion,
  signal,
) {
  const { left, right, evidence, prefixOnly } = candidate;
  const verify = (a, b) =>
    confirmFaceMotion(
      { first: left.frame, last: right.frame, left: a, right: b },
      source,
      trackRegion,
      signal,
      () => [],
      "observed-coverage",
    );
  let boxes = prefixOnly ? undefined : await verify(left.box, right.box);
  const widthRatio =
    (right.box[2] - right.box[0]) / (left.box[2] - left.box[0]);
  if (
    !boxes &&
    left.covered &&
    right.covered &&
    times[right.frame] - times[left.frame] <= 0.26 &&
    (widthRatio >= 1.3 || widthRatio <= 1 / 1.3)
  ) {
    // Two views of a face may give different sizes. Retry with like-sized CSRT windows.
    const [a, b] = comparableSeeds(left.box, right.box);
    boxes = await verify(a, b);
  }
  if (
    boxes &&
    !evidence.some(
      ({ box, frame }) =>
        faceCenterDistance(box, boxes[frame - left.frame - 1]) > 0.42,
    )
  ) {
    return { first: left.frame, boxes: [left.box, ...boxes, right.box] };
  }
  const prefix = await continueFromEarlierSightings(
    candidate,
    source,
    trackRegion,
    signal,
  );
  if (prefix) return { first: left.frame + 1, boxes: prefix };
}
async function recoverFaceCoverageFromObservations(
  protectedSpans,
  detections,
  times,
  source,
  trackRegion,
  signal,
) {
  const occupied = times.map(() => []);
  for (const { first, boxes } of protectedSpans)
    boxes.forEach((box, i) => occupied[first + i].push(box));
  const candidates = findObservedFaceGaps(
    findTrajectories(detections, occupied, times),
    times,
  );
  const checked = [];
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(CONCURRENT_CHECKS, candidates.length) },
      async () => {
        while (next < candidates.length) {
          const index = next++;
          signal.throwIfAborted();
          try {
            checked[index] = await verifyObservedGap(
              candidates[index],
              times,
              source,
              trackRegion,
              signal,
            );
          } catch {
            signal.throwIfAborted();
          }
        }
      },
    ),
  );
  signal.throwIfAborted();
  const budget = faceTargetLaneLimit(source.clipFrameCount ?? times.length);
  const result = [];
  for (const path of checked) {
    if (!path) continue;
    let span;
    path.boxes.forEach((box, i) => {
      const frame = path.first + i;
      const boxes = occupied[frame];
      if (
        boxes.length >= budget ||
        boxes.some((other) => containsFaceCenter(other, box))
      ) {
        span = undefined;
        return;
      }
      if (!span) {
        span = { first: frame, boxes: [] };
        result.push(span);
      }
      span.boxes.push(box);
      boxes.push(box);
    });
  }
  return result;
}

module.exports = { recoverFaceCoverageFromObservations };
