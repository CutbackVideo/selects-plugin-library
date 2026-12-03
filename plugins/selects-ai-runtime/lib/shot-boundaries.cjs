"use strict";
const { thumbnail } = require("./frame-change.cjs");

function compare(before, after) {
  let change = 0, changed = 0;
  let sumA = 0, sumB = 0, squareA = 0, squareB = 0, product = 0;
  for (let i = 0; i < before.length; i += 3) {
    const a = (before[i] + 2 * before[i + 1] + before[i + 2]) / 4;
    const b = (after[i] + 2 * after[i + 1] + after[i + 2]) / 4;
    const delta = Math.abs(b - a);
    change += delta;
    if (delta > 22) changed++;
    sumA += a;
    sumB += b;
    squareA += a * a;
    squareB += b * b;
    product += a * b;
  }
  const pixels = before.length / 3;
  const covariance = product - sumA * sumB / pixels;
  const norm = Math.sqrt(Math.max(0, squareA - sumA * sumA / pixels) *
                         Math.max(0, squareB - sumB * sumB / pixels));
  return { change: change / (pixels * 255), fraction: changed / pixels,
    correlation: norm ? covariance / norm : 0 };
}

function shotBoundaries(startSeconds, fps, frameCount) {
  const starts = [];
  let previous, previousChange = 0, previousTime = -Infinity;
  function observe(rgb, width, height, time) {
    // Detection windows share source pictures at their boundary.
    if (time <= previousTime) return;
    const current = thumbnail(rgb, width, height);
    if (previous) {
      const { change, fraction, correlation } = compare(previous, current);
      // Require widespread structural change. A flash that preserves the
      // arrangement of light and dark pixels can change their mean sharply.
      if (Math.min(change, Math.abs(change - previousChange)) >= 0.10 &&
          fraction >= 0.43 && correlation < 0.80) {
        const frame = Math.ceil((time - startSeconds - 1e-6) * fps);
        if (frame > 0 && frame < frameCount && starts.at(-1) !== frame) starts.push(frame);
      }
      previousChange = change;
    }
    previous = current;
    previousTime = time;
  }
  return { starts, observe };
}
module.exports = { shotBoundaries };
