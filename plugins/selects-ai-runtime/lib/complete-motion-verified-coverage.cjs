"use strict";
const { faceTargetLaneLimit } = require("./face-target-graph.cjs");
const { confirmFaceMotion } = require("./bridge-face-tracks-with-motion.cjs");
const { faceCenterDistance } = require("./face-motion-track.cjs");
const MAX_CHECKS = 24;
function between(a, b, fraction) {
  return a.map((edge, i) => edge + (b[i] - edge) * fraction);
}
async function completeMotionVerifiedCoverage(
  recovered,
  existing,
  detections,
  sourceTimes,
  source,
  trackRegion,
  signal,
) {
  if (!recovered.length) return [];
  const occupied = sourceTimes.map(() => []);
  for (const { first, boxes } of [...existing, ...recovered])
    boxes.forEach((box, i) => occupied[first + i].push(box));
  const proposals = [];
  for (const { first, boxes } of recovered) {
    for (const direction of [-1, 1]) {
      const index = direction < 0 ? 0 : boxes.length - 1;
      const edge = first + index;
      const endpoint = boxes[index];
      const adjacent = edge + direction;
      // Recovered masks already cover the next position in this direction.
      if (
        occupied[adjacent]?.some(
          (box) => faceCenterDistance(box, endpoint) <= 0.34,
        )
      )
        continue;
      for (let steps = 2; steps <= 3; steps++) {
        const at = edge + direction * steps;
        if (
          !occupied[at] ||
          Math.abs(sourceTimes[edge] - sourceTimes[at]) > 0.14 ||
          sourceTimes[edge] === sourceTimes[at]
        )
          continue;
        const matches = occupied[at].filter(
          (box) =>
            faceCenterDistance(box, endpoint) <= 0.7 &&
            detections[at].some(
              ({ box: detection }) =>
                faceCenterDistance(detection, box) <= 0.25,
            ),
        );
        if (matches.length !== 1) continue;
        const [other] = matches;
        const hole = Array.from({ length: steps - 1 }, (_, i) => {
          const step = i + 1;
          return {
            frame: edge + direction * step,
            box: between(endpoint, other, step / steps),
          };
        });
        if (
          hole.some(({ frame, box }) =>
            occupied[frame].some((b) => faceCenterDistance(box, b) < 0.42),
          ) ||
          !hole.some(({ frame, box }) =>
            detections[frame].some(
              (hit) => faceCenterDistance(box, hit.box) <= 0.26,
            ),
          )
        )
          continue;
        const a =
          direction < 0
            ? { first: at, last: edge, left: other, right: endpoint }
            : { first: edge, last: at, left: endpoint, right: other };
        proposals.push(a);
        break;
      }
    }
  }
  const result = [];
  const budget = faceTargetLaneLimit(source.clipFrameCount ?? sourceTimes.length);
  for (const gap of proposals.slice(0, MAX_CHECKS)) {
    signal.throwIfAborted();
    try {
      const boxes = await confirmFaceMotion(
        gap,
        source,
        trackRegion,
        signal,
        (frame) => occupied[frame],
        "observed-coverage",
      );
      const first = gap.first + 1;
      if (!boxes || boxes.some((_, i) => occupied[first + i].length >= budget))
        continue;
      boxes.forEach((box, i) => occupied[first + i].push(box));
      result.push({ first, boxes });
    } catch {
      signal.throwIfAborted();
    }
  }
  return result;
}

module.exports = { completeMotionVerifiedCoverage };
