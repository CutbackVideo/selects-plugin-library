'use strict';

function denseTiles(width, height, faces) {
  if (Math.max(width, height) < 1280 || faces.length < 8) return [];
  const small = faces.filter(({ box }) =>
    Math.max(box.xmax - box.xmin, box.ymax - box.ymin) <= Math.max(width, height) / 18);
  if (small.length < 6) return [];
  const w = Math.ceil(width * .56);
  const h = Math.ceil(height * .56);
  const right = width - w;
  const bottom = height - h;
  return [[0, 0], [right, 0], [0, bottom], [right, bottom],
    [Math.floor(right / 2), Math.floor(bottom / 2)]].map(([x, y]) => ({ x, y, w, h }));
}

function duplicates(a, b) {
  const w = Math.max(0, Math.min(a.xmax, b.xmax) - Math.max(a.xmin, b.xmin));
  const h = Math.max(0, Math.min(a.ymax, b.ymax) - Math.max(a.ymin, b.ymin));
  const area = box => (box.xmax - box.xmin) * (box.ymax - box.ymin);
  return w * h >= .55 * Math.min(area(a), area(b));
}

async function detectDenseFaces(rgb, width, height, detect) {
  const full = await detect(rgb, width, height);
  const tiles = denseTiles(width, height, full);
  if (!tiles.length) return full;

  const { w, h } = tiles[0];
  const patch = new Uint8Array(w * h * 3);
  const supplemental = [];
  for (const { x, y } of tiles) {
    for (let row = 0; row < h; row++) {
      const start = ((y + row) * width + x) * 3;
      patch.set(rgb.subarray(start, start + w * 3), row * w * 3);
    }
    for (const { box, landmarks, score } of await detect(patch, w, h)) {
      // Artificial crop boundaries can truncate a face. The overlapping tiles
      // give these candidates another view with their full surroundings.
      if ((x && box.xmin < 2) || (y && box.ymin < 2) ||
          (x + w < width && box.xmax > w - 2) ||
          (y + h < height && box.ymax > h - 2)) continue;
      supplemental.push({
        box: { xmin: box.xmin + x, ymin: box.ymin + y, xmax: box.xmax + x, ymax: box.ymax + y },
        landmarks: landmarks.map(point => ({ x: point.x + x, y: point.y + y })),
        score,
        coverageOnly: true,
      });
    }
  }
  const accepted = [...full];
  supplemental.sort((a, b) => b.score - a.score);
  for (const face of supplemental) {
    if (!accepted.some(current => duplicates(current.box, face.box))) accepted.push(face);
  }
  return accepted;
}

module.exports = { detectDenseFaces, denseTiles };
