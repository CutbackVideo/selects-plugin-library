"use strict";
const MAX_SIMULTANEOUS_TARGETS = 512;
const TARGETS_PER_PASS = 16;
function faceTargetLaneLimit(frames) {
  return Math.min(MAX_SIMULTANEOUS_TARGETS, Math.floor(1000000 / frames));
}
function boundsForFace([x, y, r, b], headPadding) {
  const px = (r - x) * 0.12;
  const py = (b - y) * 0.18;
  // Saved face targets can still include an upper guard.
  const bottom =
    typeof headPadding === "number" &&
    Number.isFinite(headPadding) &&
    headPadding > 0
      ? y + Math.min((b - y) / 4, headPadding)
      : b + py;
  return [x - px, y - py, r + px, bottom];
}

module.exports = { faceTargetLaneLimit, boundsForFace };
