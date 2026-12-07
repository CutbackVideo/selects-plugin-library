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
const FACE_DETECTION_VERSION = 32;

module.exports = { faceBoxOverlap, FACE_DETECTION_VERSION };
