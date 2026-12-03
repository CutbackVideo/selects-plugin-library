exports.referencePatch = referencePatch;
exports.findBoxAppearance = findBoxAppearance;
const SIDE = 10;
function patch(img, x, y, w, h) {
  const raw = [];
  for (let j = 0; j < SIDE; j++)
    for (let i = 0; i < SIDE; i++)
      raw.push(
        img.gray[
          Math.min(img.h - 1, y + Math.floor(((j + 0.5) * h) / SIDE)) * img.w +
            Math.min(img.w - 1, x + Math.floor(((i + 0.5) * w) / SIDE))
        ],
      );
  return raw;
}
function referencePatch(ref, rect) {
  const x = Math.max(0, Math.round(rect[0] * ref.w)),
    y = Math.max(0, Math.round(rect[1] * ref.h));
  const w = Math.round((rect[2] - rect[0]) * ref.w),
    h = Math.round((rect[3] - rect[1]) * ref.h);
  if (w < 5 || h < 5) return;
  const sample = patch(ref, x, y, w, h),
    mean = sample.reduce((a, b) => a + b, 0) / sample.length;
  const centered = sample.map((v) => v - mean),
    energy = centered.reduce((a, b) => a + b * b, 0);
  if (energy < sample.length * 100) return;
  return { sample, x, y, w, h };
}
function findBoxAppearance(ref, img) {
  if (!ref) return;
  const { sample, w, h } = ref;
  const mean = sample.reduce((sum, n) => sum + n, 0) / sample.length,
    centered = sample.map((n) => n - mean),
    energy = centered.reduce((sum, n) => sum + n * n, 0);
  const matches = [];
  function consider(xx, yy, sw, sh) {
    const pixels = patch(img, xx, yy, sw, sh);
    let sum = 0,
      squares = 0,
      cross = 0;
    for (let i = 0; i < pixels.length; i++) {
      const v = pixels[i];
      sum += v;
      squares += v * v;
      cross += v * centered[i];
    }
    const variance = squares - (sum * sum) / pixels.length;
    if (variance < pixels.length * 64) return;
    const score = cross / Math.sqrt(energy * variance);
    if (score > 0.84) matches.push({ x: xx, y: yy, w: sw, h: sh, score });
  }
  // The original position can fall between two grid probes, even on the same picture.
  if (ref.x + w <= img.w && ref.y + h <= img.h) consider(ref.x, ref.y, w, h);
  for (const scale of [1, 0.8, 1.25]) {
    const sw = Math.max(5, Math.round(w * scale)),
      sh = Math.max(5, Math.round(h * scale));
    for (let yy = 0; yy + sh <= img.h; yy += Math.max(1, Math.floor(sh / 12)))
      for (
        let xx = 0;
        xx + sw <= img.w;
        xx += Math.max(1, Math.floor(sw / 12))
      ) {
        consider(xx, yy, sw, sh);
      }
  }
  matches.sort((a, b) => b.score - a.score);
  const best = matches[0];
  if (!best || best.score < 0.9) return;
  const rival = matches.find(
    (m) =>
      Math.abs(m.x + m.w / 2 - (best.x + best.w / 2)) > best.w * 0.5 ||
      Math.abs(m.y + m.h / 2 - (best.y + best.h / 2)) > best.h * 0.5,
  );
  if (rival && best.score - rival.score < 0.055) return;
  return [
    best.x / img.w,
    best.y / img.h,
    (best.x + best.w) / img.w,
    (best.y + best.h) / img.h,
  ];
}
