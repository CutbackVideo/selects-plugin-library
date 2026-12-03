"use strict";
const { thumbnail } = require("./frame-change.cjs");

// Convert once per source picture. Hue is circular and becomes unreliable
// near gray, so its contribution scales with the smaller saturation.
function colorChannels(rgb) {
  const hsv = new Float32Array(rgb.length);
  for (let i = 0; i < rgb.length; i += 3) {
    const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
    const high = Math.max(r, g, b), range = high - Math.min(r, g, b);
    if (range) {
      const sector = high === r ? (g - b) / range + (g < b ? 6 : 0)
        : high === g ? (b - r) / range + 2 : (r - g) / range + 4;
      hsv[i] = 30 * sector;
      hsv[i + 1] = 255 * range / high;
    }
    hsv[i + 2] = high;
  }
  return hsv;
}

function compare(before, after, oldColor, newColor) {
  const tiles = new Uint16Array(16);
  let colorDistance = 0;
  let change = 0, changed = 0;
  let sumA = 0, sumB = 0, squareA = 0, squareB = 0, product = 0;
  for (let i = 0; i < before.length; i += 3) {
    const a = (before[i] + 2 * before[i + 1] + before[i + 2]) / 4;
    const b = (after[i] + 2 * after[i + 1] + after[i + 2]) / 4;
    const delta = Math.abs(b - a);
    change += delta;
    if (delta > 22) changed++;
    const hue = Math.abs(oldColor[i] - newColor[i]);
    const saturation = Math.min(oldColor[i + 1], newColor[i + 1]);
    colorDistance += (Math.min(hue, 180 - hue) * saturation / 255 +
      Math.abs(oldColor[i + 1] - newColor[i + 1]) +
      Math.abs(oldColor[i + 2] - newColor[i + 2])) / 3;
    if (Math.max(Math.abs(before[i] - after[i]), Math.abs(before[i + 1] - after[i + 1]),
        Math.abs(before[i + 2] - after[i + 2])) > 14) {
      const pixel = i / 3;
      tiles[Math.floor(pixel % 64 / 16) + 4 * Math.floor(pixel / (64 * 9))]++;
    }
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
    correlation: norm ? covariance / norm : 0,
    colorDistance: colorDistance / pixels,
    broad: tiles.filter(count => count >= 0.30 * 16 * 9).length >= 8 };
}

function shotBoundaries(startSeconds, fps, frameCount) {
  const starts = [];
  let previous, previousColor, previousChange = 0, previousTime = -Infinity;
  // Keep two neighboring transitions on each side of a possible color cut.
  const recent = [{ frame: 0, colorDistance: 0 }];
  function record(frame) {
    if (frame <= 0 || frame >= frameCount) return;
    let i = starts.length;
    while (i && starts[i - 1] > frame) i--;
    if (starts[i - 1] !== frame) starts.splice(i, 0, frame);
  }
  function observe(rgb, width, height, time) {
    // Detection windows share source pictures at their boundary.
    if (time <= previousTime) return;
    const current = thumbnail(rgb, width, height);
    const color = colorChannels(current);
    if (previous) {
      const { change, fraction, correlation, colorDistance, broad } =
        compare(previous, current, previousColor, color);
      const frame = Math.ceil((time - startSeconds - 1e-6) * fps);
      // Require widespread structural change. A flash that preserves the
      // arrangement of light and dark pixels can change their mean sharply.
      if (Math.min(change, Math.abs(change - previousChange)) >= 0.10 &&
          fraction >= 0.43 && correlation < 0.80) {
        record(frame);
      }
      recent.push({ frame, colorDistance, candidate: broad && correlation < 0.80 });
      if (recent.length === 5) {
        const [a, b, center, d, e] = recent;
        const adjacent = (a.colorDistance + b.colorDistance + d.colorDistance + e.colorDistance) / 4;
        if (center.candidate && center.colorDistance >= 10 &&
            center.colorDistance >= 2.5 * Math.max(0.5, adjacent)) record(center.frame);
        recent.shift();
      }
      previousChange = change;
    }
    previous = current;
    previousColor = color;
    previousTime = time;
  }
  return { starts, observe };
}
module.exports = { shotBoundaries };
