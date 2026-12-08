"use strict";
function faceBoxOverlap(a, b) {
  const area =
    Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return (
    area /
    ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - area)
  );
}
function paddedFaceBox([x, y, r, b], width, height) {
  const margin = (Math.max(width, height) / 640) * 8;
  const dx = Math.min((r - x) / 2, margin / width);
  const dy = Math.min((b - y) / 2, margin / height);
  return [Math.max(0, x - dx), Math.max(0, y - dy),
    Math.min(1, r + dx), Math.min(1, b + dy)];
}

const FACE_DETECTION_VERSION = 33;

module.exports = { faceBoxOverlap, paddedFaceBox, FACE_DETECTION_VERSION };
