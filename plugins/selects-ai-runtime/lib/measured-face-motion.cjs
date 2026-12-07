"use strict";

// A small, contrast-normalized patch includes the face and its immediate
// surroundings. It is only compared between neighboring measured pictures.
function facePatch(rgb, width, height, box) {
  const [left, top, right, bottom] = box;
  const patch = new Float32Array(81);
  let sum = 0;
  for (let y = 0; y < 9; y++) {
    for (let x = 0; x < 9; x++) {
      const u = left + ((x + 0.5) / 5 - 0.4) * (right - left);
      const v = top + ((y + 0.5) / 5 - 0.4) * (bottom - top);
      const col = Math.max(0, Math.min(width - 1, Math.floor(u * width)));
      const row = Math.max(0, Math.min(height - 1, Math.floor(v * height)));
      const i = (row * width + col) * 3;
      const value = (rgb[i] + 2 * rgb[i + 1] + rgb[i + 2]) / 4;
      patch[y * 9 + x] = value;
      sum += value;
    }
  }
  let energy = 0;
  for (let i = 0; i < patch.length; i++) {
    patch[i] -= sum / patch.length;
    energy += patch[i] * patch[i];
  }
  if (energy < patch.length * 25) return;
  const norm = Math.sqrt(energy);
  for (let i = 0; i < patch.length; i++) patch[i] /= norm;
  return patch;
}

function candidate(before, after) {
  if (!before.patch || !after.patch) return;
  const a = before.box,
    b = after.box;
  const aw = a[2] - a[0],
    ah = a[3] - a[1],
    bw = b[2] - b[0],
    bh = b[3] - b[1];
  if (
    Math.min(aw, bw) < 0.6 * Math.max(aw, bw) ||
    Math.min(ah, bh) < 0.6 * Math.max(ah, bh)
  )
    return;
  const dx = (b[0] + b[2] - a[0] - a[2]) / 2;
  const dy = (b[1] + b[3] - a[1] - a[3]) / 2;
  if (Math.abs(dx) > 0.25 || Math.abs(dy) > 0.2) return;
  let similarity = 0;
  for (let i = 0; i < before.patch.length; i++)
    similarity += before.patch[i] * after.patch[i];
  if (similarity < 0.47) return;
  return {
    before,
    after,
    dx,
    dy,
    width: (aw + bw) / 2,
    height: (ah + bh) / 2,
    similarity,
  };
}

function best(matches) {
  const [first, second] = matches.sort((a, b) => b.similarity - a.similarity);
  if (
    first &&
    first.similarity >= 0.55 &&
    (!second || first.similarity - second.similarity > 0.08)
  )
    return first;
}

function median(values) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// A reciprocal appearance match disambiguates a moving face. A translation
// shared by several matches can also align faces whose patches are too alike.
function previousFaceBoxes(previous, current) {
  const outgoing = previous.map(() => []);
  const incoming = current.map((after) => {
    const matches = [];
    previous.forEach((before, i) => {
      const match = candidate(before, after);
      if (match) {
        outgoing[i].push(match);
        matches.push(match);
      }
    });
    return best(matches);
  });
  const reverse = new Set(outgoing.map(best));
  const pairs = incoming.filter((match) => match && reverse.has(match));
  let dx = 0,
    dy = 0;
  if (pairs.length >= 3) {
    const x = median(pairs.map((m) => m.dx)),
      y = median(pairs.map((m) => m.dy));
    if (
      pairs.filter(
        (m) => Math.hypot((m.dx - x) / m.width, (m.dy - y) / m.height) < 0.5,
      ).length >
      pairs.length / 2
    ) {
      dx = x;
      dy = y;
    }
  }
  const hints = new Map();
  for (const m of pairs) {
    const residual = Math.hypot((m.dx - dx) / m.width, (m.dy - dy) / m.height);
    if (residual < 0.6 || (residual < 1.5 && m.similarity >= 0.75))
      hints.set(m.after, m.before.box);
  }
  if (dx || dy)
    for (const face of current) {
      if (!hints.has(face)) {
        const [l, t, r, b] = face.box;
        hints.set(face, [l - dx, t - dy, r - dx, b - dy]);
      }
    }
  return hints;
}
module.exports = { facePatch, previousFaceBoxes };
