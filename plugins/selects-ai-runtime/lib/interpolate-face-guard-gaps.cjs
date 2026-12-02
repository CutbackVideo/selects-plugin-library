"use strict";
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");
/** Interpolate only unique, reciprocal matches across consecutive missing pictures. */
function interpolateFaceGuardGaps(guards, sourceTimes, missing = 1) {
  const rows = sourceTimes.map(() => []);
  for (const { first, boxes } of guards)
    boxes.forEach((box, i) => rows[first + i].push(box));
  const gaps = [];
  for (let first = 1; first + missing < rows.length; first++) {
    const end = first + missing;
    const elapsed = sourceTimes[end] - sourceTimes[first - 1];
    const times = sourceTimes.slice(first, end + 1);
    if (elapsed > 0.18 || times.some((t, i) => t <= sourceTimes[first - 1 + i]))
      continue;
    const before = rows[first - 1];
    const matches = before.map((a) =>
      rows[end].filter((b) => faceBoxOverlap(a, b) >= 0.2),
    );
    const owners = new Map();
    for (const candidates of matches)
      for (const box of candidates) owners.set(box, (owners.get(box) ?? 0) + 1);
    for (const [index, candidates] of matches.entries()) {
      const [b] = candidates;
      if (candidates.length !== 1 || owners.get(b) !== 1) continue;
      const a = before[index];
      // Two unseen pictures require agreement on both position and size.
      if (missing === 2 && faceBoxOverlap(a, b) < 0.5) continue;
      const boxes = times.slice(0, missing).map((t) => {
        const fraction = (t - sourceTimes[first - 1]) / elapsed;
        return a.map((v, k) => v + fraction * (b[k] - v));
      });
      if (
        boxes.every(
          (box, i) =>
            !rows[first + i].some(
              (observed) => faceBoxOverlap(observed, box) >= 0.3,
            ),
        )
      )
        gaps.push({ first, boxes });
    }
  }
  return gaps;
}

module.exports = { interpolateFaceGuardGaps };
