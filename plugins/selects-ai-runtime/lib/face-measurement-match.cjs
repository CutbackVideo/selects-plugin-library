"use strict";
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");
const HEAD_OVERLAP = 0.35;
const AMBIGUITY_MARGIN = 0.12;
function intersect(a, b) {
  const box = [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ];
  if (box[0] < box[2] && box[1] < box[3]) return box;
}
function containsBox(outer, inner) {
  return (
    outer[0] <= inner[0] &&
    outer[1] <= inner[1] &&
    outer[2] >= inner[2] &&
    outer[3] >= inner[3]
  );
}
function containsCenter(outer, inner) {
  const x = (inner[0] + inner[2]) / 2,
    y = (inner[1] + inner[3]) / 2;
  return outer[0] <= x && x < outer[2] && outer[1] <= y && y < outer[3];
}
/** A supplemental box can contain a smaller, selected face. */
function coversSelectedDetection(box, selected) {
  if (!intersect(box, selected)) return false;
  return containsCenter(box, selected) || faceBoxOverlap(box, selected) >= 0.3;
}
/** Face and whole-head measurements can have very different areas. For a
 * smaller box mostly contained in the larger one, compare their centers too. */
function sameHead(a, b) {
  if (faceBoxOverlap(a, b) >= HEAD_OVERLAP) return true;
  let alignment = 1;
  for (const axis of [0, 1]) {
    const aw = a[axis + 2] - a[axis],
      bw = b[axis + 2] - b[axis];
    const common =
      Math.min(a[axis + 2], b[axis + 2]) - Math.max(a[axis], b[axis]);
    if (common < 0.75 * Math.min(aw, bw)) return false;
    const delta = Math.abs(a[axis] + aw / 2 - b[axis] - bw / 2);
    alignment = Math.min(alignment, 1 - (2 * delta) / Math.max(aw, bw));
  }
  return 0.75 * alignment >= HEAD_OVERLAP;
}
// Assign a raw face to a measured head only when the face center is inside
// and most of the face is covered. Leave contested measurements independent.
function supportingHead(face, heads) {
  const area = (face[2] - face[0]) * (face[3] - face[1]);
  let best;
  let score = 0,
    second = 0;
  for (const head of heads) {
    if (face === head) return head;
    if (!containsCenter(head, face)) continue;
    const hit = intersect(face, head);
    const overlap = ((hit[2] - hit[0]) * (hit[3] - hit[1])) / area;
    if (overlap > score) {
      second = score;
      best = head;
      score = overlap;
    } else second = Math.max(second, overlap);
  }
  if (score >= 0.5 && score - second >= AMBIGUITY_MARGIN) return best;
}
// Detections of the same head from two passes can overlap. Two competing
// heads with similar scores are an ambiguous association, including at crossings.
function matchPredictedFace(prediction, candidates) {
  let best;
  let score = 0;
  for (const box of candidates) {
    const overlap = faceBoxOverlap(box, prediction);
    if (overlap > score) {
      score = overlap;
      best = box;
    }
  }
  if (!best || score < HEAD_OVERLAP) return;
  for (const box of candidates) {
    if (
      box !== best &&
      faceBoxOverlap(prediction, box) > score - AMBIGUITY_MARGIN &&
      faceBoxOverlap(best, box) < 0.5
    )
      return;
  }
  return best;
}

module.exports = {
  intersect,
  containsBox,
  coversSelectedDetection,
  sameHead,
  supportingHead,
  matchPredictedFace,
};
