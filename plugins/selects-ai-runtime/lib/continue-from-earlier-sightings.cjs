"use strict";
const {
  faceCenterDistance,
  trackFaceMotion,
} = require("./face-motion-track.cjs");
const { faceBoxOverlap } = require("./face-appearances.cjs");
async function continueFromEarlierSightings(
  { previous, left, right },
  source,
  trackRegion,
  signal,
) {
  if (!previous) return;
  const span = right.frame - left.frame;
  if (span / source.fps > 0.26) return;
  const last = left.frame + Math.min(span - 1, Math.floor(source.fps * 0.17));
  const first = await trackFaceMotion(
    source,
    previous,
    last,
    trackRegion,
    signal,
  );
  if (!first) return;
  const second = await trackFaceMotion(source, left, last, trackRegion, signal);
  if (!second) return;
  const result = [];
  let prior = left.box;
  for (let frame = left.frame; frame <= last; frame++) {
    const i = frame - previous.frame,
      j = frame - left.frame;
    // A CSRT review mark can cover the whole window through a later texture
    // change. Require one unmarked trajectory and agreement at this frame.
    if (
      !first.hasObservation(i) ||
      !second.hasObservation(j) ||
      (first.needsReview(i) && second.needsReview(j))
    )
      break;
    const a = first.boxAt(i);
    const b = second.boxAt(j);
    if (
      faceBoxOverlap(a, b) < 0.72 ||
      faceCenterDistance(a, b) > 0.14 ||
      faceCenterDistance(prior, b) > 0.34
    )
      break;
    if (frame === left.frame) continue;
    prior = b;
    result.push(
      a.map((edge, k) => Math.max(0, Math.min(1, (edge + b[k]) / 2))),
    );
  }
  return result.length ? result : undefined;
}

module.exports = { continueFromEarlierSightings };
