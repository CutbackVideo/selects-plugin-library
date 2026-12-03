"use strict";

// Compare the texture inside a manual selection. Ignore a narrow outside rim so
// a changing background doesn't dominate a small moving object.
const SIDE = 10;
function describe(image, rect) {
  const [l, t, r, b] = rect;
  if (
    l < 0 ||
    t < 0 ||
    r > 1 ||
    b > 1 ||
    (r - l) * image.w < 4 ||
    (b - t) * image.h < 4
  )
    return;
  const values = new Float32Array(SIDE * SIDE);
  let sum = 0,
    squares = 0;
  for (let y = 0; y < SIDE; y++) {
    const row =
      Math.max(
        0,
        Math.min(
          image.h - 1,
          Math.floor(
            (t + (b - t) * (0.08 + (0.84 * (y + 0.5)) / SIDE)) * image.h,
          ),
        ),
      ) * image.w;
    for (let x = 0; x < SIDE; x++) {
      const col = Math.max(
        0,
        Math.min(
          image.w - 1,
          Math.floor(
            (l + (r - l) * (0.08 + (0.84 * (x + 0.5)) / SIDE)) * image.w,
          ),
        ),
      );
      const v = image.gray[row + col];
      values[y * SIDE + x] = v;
      sum += v;
      squares += v * v;
    }
  }
  const mean = sum / values.length,
    norm = Math.sqrt(Math.max(0, squares - sum * mean));
  if (norm < 50) return;
  for (let i = 0; i < values.length; i++) values[i] = (values[i] - mean) / norm;
  return { values, mean };
}
function similarity(a, b) {
  if (!a || !b) return -1;
  let dot = 0;
  for (let i = 0; i < a.values.length; i++) dot += a.values[i] * b.values[i];
  return dot - Math.abs(a.mean - b.mean) / 255;
}
function overlap(a, b) {
  const both =
    Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return (
    both /
    ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - both)
  );
}
function localMatch(image, last, refs, minimum) {
  const w = last[2] - last[0],
    h = last[3] - last[1];
  let best,
    score = minimum,
    rival = -1;
  const hits = [];
  for (const scale of [1, 0.85, 1.15])
    for (let y = -4; y <= 4; y++)
      for (let x = -4; x <= 4; x++) {
        const cx = (last[0] + last[2]) / 2 + (x * w) / 5,
          cy = (last[1] + last[3]) / 2 + (y * h) / 5;
        const rect = [
            cx - (w * scale) / 2,
            cy - (h * scale) / 2,
            cx + (w * scale) / 2,
            cy + (h * scale) / 2,
          ],
          desc = describe(image, rect);
        const value = Math.max(...refs.map((ref) => similarity(ref, desc)));
        if (value < minimum - 0.08) continue;
        hits.push({ rect, value });
        if (value > score) {
          score = value;
          best = rect;
        }
      }
  if (!best) return;
  for (const hit of hits)
    if (overlap(hit.rect, best) < 0.2) rival = Math.max(rival, hit.value);
  if (score - rival >= 0.07) return best;
}

function regionAppearanceGuard(image, seed) {
  const anchor = describe(image, seed);
  if (!anchor) return;
  let last = seed,
    recent = anchor,
    lost = 0,
    local = false,
    age = 0;
  // Keep the seed alongside recent confirmed views so a transient obstruction
  // cannot immediately replace the entire appearance history.
  const trusted = [anchor];
  return function locate(image, raw) {
    age++;
    const valid = raw && raw[2] > raw[0] && raw[3] > raw[1];
    const patch = valid ? describe(image, raw) : undefined;
    const stable = patch
      ? Math.max(...trusted.map((ref) => similarity(ref, patch)))
      : -1;
    const previous = similarity(recent, patch);
    const near = valid && overlap(raw, last) > 0.12;
    let box;
    if (
      valid &&
      ((near && !lost && (stable >= 0.4 || previous >= 0.55)) ||
        (stable >= 0.78 && near))
    ) {
      box = raw;
      local = false;
      if (!lost && near && previous > 0.66 && age % 8 === 0) {
        if (trusted.length >= 6) trusted.splice(1, 1);
        trusted.push(patch);
      }
    } else if (!lost || lost % 4 === 0) {
      // A lost tracker can stay locked on the background. Search near the last
      // confirmed target and require a distinct match before reseeding.
      box = localMatch(image, last, trusted, lost || !local ? 0.75 : 0.64);
      if (box) local = true;
    }
    if (!box) {
      lost++;
      return;
    }
    lost = 0;
    last = box;
    recent = box === raw ? patch : describe(image, box);
    return box;
  };
}
module.exports = { regionAppearanceGuard };
