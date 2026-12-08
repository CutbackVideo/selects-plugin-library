"use strict";
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");
const { previousFaceBoxes } = require("./measured-face-motion.cjs");

const side = 128;

// Two independent detections nominate one small region in the missing picture.
// The crop must contain a new YuNet measurement at the expected location.
async function measureMissingFaces(left, middle, right, detectCrop) {
  if (!left.faces || !middle.faces || !right.faces || !middle.rgb) return [];
  const primary = (picture) =>
    picture.faces.filter((face) => !face.coverageOnly);
  const before = primary(left),
    after = primary(right);
  if (Math.min(before.length, after.length) < 2) return [];
  const paired = previousFaceBoxes(before, after);
  const fraction =
    (middle.sample.sourceTimeSeconds - left.sample.sourceTimeSeconds) /
    (right.sample.sourceTimeSeconds - left.sample.sourceTimeSeconds);
  const requests = [];
  for (const [face, expectedBefore] of paired) {
    const matches = before.filter(
      (f) => faceBoxOverlap(f.box, expectedBefore) > 0.3,
    );
    if (matches.length !== 1) continue;
    const start = matches[0];
    const box = start.box.map((v, i) => v + (face.box[i] - v) * fraction);
    if (
      middle.faces.some(
        (f) => !f.coverageOnly && faceBoxOverlap(f.box, box) > 0.25,
      )
    )
      continue;
    requests.push({ start, box });
  }
  const found = [];
  for (const { start, box } of requests.slice(0, 8)) {
    if (
      requests.filter(
        (r) => r.start === start || faceBoxOverlap(r.box, box) > 0.2,
      ).length !== 1
    )
      continue;
    const hit = await detectCrop(middle.rgb, box);
    if (
      hit &&
      !middle.faces.some(
        (f) => !f.coverageOnly && faceBoxOverlap(f.box, hit.box) > 0.2,
      )
    )
      found.push(hit);
  }
  return found;
}

function faceCrop(rgb, width, height, box, scale) {
  const cx = ((box[0] + box[2]) * width) / 2,
    cy = ((box[1] + box[3]) * height) / 2;
  const edge = Math.round(
    Math.max((box[2] - box[0]) * width, (box[3] - box[1]) * height) * scale,
  );
  if (edge < 8 || edge > side * 1.5) return;
  const x = Math.max(0, Math.min(width - edge, Math.floor(cx - edge / 2)));
  const y = Math.max(0, Math.min(height - edge, Math.floor(cy - edge / 2)));
  if (edge > Math.min(width, height)) return;
  const pixels = Buffer.allocUnsafe(side * side * 3);
  for (let j = 0; j < side; j++) {
    const src = ((y + Math.floor((j * edge) / side)) * width + x) * 3;
    for (let i = 0; i < side; i++) {
      const offset = src + Math.floor((i * edge) / side) * 3;
      const out = (j * side + i) * 3;
      pixels[out] = rgb[offset];
      pixels[out + 1] = rgb[offset + 1];
      pixels[out + 2] = rgb[offset + 2];
    }
  }
  return { pixels, edge, x, y };
}
async function detectFaceInCrop(rgb, size, display, box, detect) {
  let weak;
  for (const scale of [4, 6]) {
    const crop = faceCrop(rgb, size.width, size.height, box, scale);
    if (!crop) return;
    const candidates = await detect(crop.pixels);
    const hits = candidates
      .map((face) => ({
        ...face,
        box: face.box.map((v, i) =>
          i % 2
            ? (crop.y + v * crop.edge) / size.height
            : (crop.x + v * crop.edge) / size.width,
        ),
        landmarks: face.landmarks.map((p) => ({
          x: ((crop.x + (p.x * crop.edge) / side) * display.width) / size.width,
          y:
            ((crop.y + (p.y * crop.edge) / side) * display.height) /
            size.height,
        })),
      }))
      .filter((face) => faceBoxOverlap(face.box, box) >= 0.32);
    if (hits.length > 1) return;
    const hit = hits[0];
    if (!hit) continue;
    // A weak detection needs a second measurement at a different scale.
    if (weak && faceBoxOverlap(weak.box, hit.box) > 0.55)
      return weak.score > hit.score ? weak : hit;
    if (hit.score >= 0.5) return hit;
    weak = hit;
  }
}
module.exports = { measureMissingFaces, detectFaceInCrop, side };
