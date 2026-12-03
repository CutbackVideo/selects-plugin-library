"use strict";
const { faceTargetLaneLimit } = require("./face-target-graph.cjs");
const { faceBoxOverlap } = require("./face-appearances.cjs");
const SINGLE_FRAME_SCORE = 0.6;
const REPEATED_SCORE = 0.5;
function alreadyRepresented(box, observed) {
  return observed.some((other) => faceBoxOverlap(box, other) >= 0.3);
}
function adjacentSourceFrames(sourceTimes, frame) {
  return [-1, 1].flatMap((direction) => {
    let other = frame + direction;
    while (sourceTimes[frame] === sourceTimes[other]) other += direction;
    const delta = Math.abs(sourceTimes[frame] - sourceTimes[other]);
    return delta <= 0.18 ? [other] : [];
  });
}
function protectUnassignedFaces(samples, sourceTimes, observed) {
  const byFrame = Array.from(samples, () => []);
  for (const { first, boxes } of observed)
    boxes.forEach((box, i) => byFrame[first + i].push(box));
  return samples.flatMap((faces, frame) => {
    const distinctNeighbors = adjacentSourceFrames(sourceTimes, frame);
    return faces.flatMap(({ box, score }) => {
      if (alreadyRepresented(box, byFrame[frame])) return [];
      const corroborated = distinctNeighbors.some((other) =>
        samples[other].some(
          (nearby) =>
            Math.max(score, nearby.score) >= REPEATED_SCORE &&
            faceBoxOverlap(box, nearby.box) >= 0.3,
        ),
      );
      return score >= SINGLE_FRAME_SCORE || corroborated
        ? [{ first: frame, boxes: [box], score }]
        : [];
    });
  });
}
function packFaceCoverage(frames, appearances, protection, clipFrames = frames) {
  const remaining = Array(frames).fill(faceTargetLaneLimit(clipFrames));
  for (const { first, boxes } of appearances)
    boxes.forEach((_, i) => remaining[first + i]--);
  const byFrame = Array.from({ length: frames }, () => []);
  for (const { first, boxes } of protection) {
    boxes.forEach((box, i) => {
      const frame = first + i;
      if (remaining[frame] <= 0 || alreadyRepresented(box, byFrame[frame]))
        return;
      byFrame[frame].push(box);
      remaining[frame]--;
    });
  }
  return packFaceCoverageFrames(byFrame);
}
function packFaceCoverageFrames(byFrame) {
  // A protection span occupies a shader lane, with one independently observed
  // box per frame. It carries no identity even when adjacent boxes follow motion.
  const packed = [];
  let open = [];
  byFrame.forEach((boxes, first) => {
    open = boxes.map((box, i) => {
      const span = open[i];
      if (span) {
        span.boxes.push(box);
        return span;
      }
      const next = { first, boxes: [box] };
      packed.push(next);
      return next;
    });
  });
  return packed;
}

module.exports = {
  adjacentSourceFrames,
  protectUnassignedFaces,
  packFaceCoverage,
  packFaceCoverageFrames,
};
