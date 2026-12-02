"use strict";
function faceCenterDistance(a, b) {
  return Math.max(
    ...[0, 1].map(
      (axis) =>
        Math.abs(a[axis] + a[axis + 2] - b[axis] - b[axis + 2]) /
        (2 * Math.max(a[axis + 2] - a[axis], b[axis + 2] - b[axis])),
    ),
  );
}
async function trackFaceMotion(source, anchor, end, trackRegion, signal) {
  const {
    frame,
    box: [x, y, right, bottom],
  } = anchor;
  const count = Math.abs(end - frame) + 1;
  signal.throwIfAborted();
  const track = await trackRegion(
    {
      path: source.path,
      displayWidth: source.displayWidth,
      displayHeight: source.displayHeight,
      fps: source.fps,
      startSeconds: source.startSeconds + Math.min(frame, end) / source.fps,
      frameCount: count,
      reverse: end < frame,
      region: { x, y, width: right - x, height: bottom - y },
    },
    signal,
  );
  signal.throwIfAborted();
  if (
    !track ||
    track.offsets.length !== count * 4 ||
    !track.offsets.every(Number.isFinite)
  )
    return;
  const stoppedAt = Math.min(...track.lost, Infinity);
  const uncertain = new Set(track.uncertain);
  const review = new Set(track.review);
  return {
    boxAt(index) {
      const offset = index * 4;
      const dx = track.offsets[offset];
      const dy = track.offsets[offset + 1];
      return [
        x + dx,
        y + dy,
        right + dx + track.offsets[offset + 2],
        bottom + dy + track.offsets[offset + 3],
      ];
    },
    // A position carried forward after tracking was lost is never an observation.
    hasObservation: (index) => index < stoppedAt && !uncertain.has(index),
    needsReview: (index) => review.has(index),
    isComplete: (allowReview) =>
      !track.lost.length && !uncertain.size && (allowReview || !review.size),
  };
}

// Both seeds are measured before tracking. Their trajectories are independent,
// but callers still require the first check to pass before accepting the pair.
async function trackFaceMotionPair(source, first, second, accept) {
  if (source.parallelTracking) {
    const [a, b] = await Promise.all([first(), second()]);
    return accept(a) ? [a, b] : [];
  }
  const a = await first();
  return accept(a) ? [a, await second()] : [];
}
module.exports = { faceCenterDistance, trackFaceMotion, trackFaceMotionPair };
