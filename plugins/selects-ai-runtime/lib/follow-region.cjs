"use strict";
const {
  referencePatch,
  findBoxAppearance,
} = require("./region-appearance.cjs");
const { trackBox } = require("./track-box.cjs");
const { recoverBoundaryFrames } = require("./recover-region-boundary.cjs");
function grayImage(bytes, w, h, channels) {
  return {
    w,
    h,
    gray: Uint8Array.from(
      { length: w * h },
      (_, i) =>
        (bytes[i * channels] +
          2 * bytes[i * channels + 1] +
          bytes[i * channels + 2]) /
        4,
    ),
  };
}
// Smooth the center with symmetric samples so steady motion has no lag.
// Keep the tracked width and height so the mask can follow changes in scale.
function stabilizeManualMask({ motion, anchor }) {
  const raw = motion.bounds;
  const bounds = raw.slice();
  function axisBounds(i, axis, smooth) {
    const size = Math.min(1, raw[i + axis + 2] - raw[i + axis]);
    const center = (j) => (raw[j + axis] + raw[j + axis + 2]) / 2;
    const current = center(i);
    const offset = smooth
      ? (center(i - 4) + center(i + 4) - 2 * current) / 4
      : 0;
    const limit = size * 0.08;
    const start = Math.max(
      0,
      Math.min(1 - size, current - size / 2 + Math.max(-limit, Math.min(limit, offset))),
    );
    return [start, start + size];
  }
  for (let i = 0; i < raw.length; i += 4) {
    if (raw[i + 2] < 0 || motion.first + i / 4 === anchor) continue;
    // Never use neighboring samples across a missing frame.
    const smooth = i > 0 && i + 4 < raw.length &&
      raw[i - 2] >= 0 && raw[i + 6] >= 0;
    const [x0, x1] = axisBounds(i, 0, smooth);
    const [y0, y1] = axisBounds(i, 1, smooth);
    bounds.splice(i, 4, x0, y0, x1, y1);
  }
  motion.bounds = bounds;
}
// All frames in this contract are relative to the supplied clip range.
async function followRegion(input, { picture, track, signal }) {
  const {
    fps,
    frameCount,
    displayWidth,
    displayHeight,
    matchWidth,
    direction,
    reference,
    capture,
    repair,
    correspondingFrame,
  } = input;
  let { seed } = input,
    captured;
  if (
    !Number.isInteger(frameCount) ||
    frameCount <= 0 ||
    frameCount > 1000000 ||
    !Number.isFinite(fps) ||
    fps <= 0 ||
    !Number.isInteger(matchWidth) ||
    matchWidth < 192 ||
    matchWidth > 512
  )
    throw Error("Invalid region range");
  if (seed && capture) {
    const image = await picture(seed.anchor, matchWidth);
    if (image) captured = referencePatch(image, seed.rect);
  } else if (!seed && reference) {
    const probes = new Set();
    if (correspondingFrame >= 0 && correspondingFrame < frameCount)
      probes.add(correspondingFrame);
    for (let i = 0; i < frameCount; i += Math.max(1, Math.round(fps / 2)))
      probes.add(i);
    for (const i of probes) {
      signal.throwIfAborted();
      const img = await picture(i, matchWidth);
      const rect = img && findBoxAppearance(reference, img);
      if (rect) {
        seed = { anchor: i, rect };
        break;
      }
    }
  }
  if (!seed) return { match: null };
  const result = await trackBox(
    track,
    "",
    displayWidth,
    displayHeight,
    fps,
    frameCount,
    0,
    seed,
    direction,
    signal,
  );
  if (repair)
    await recoverBoundaryFrames(
      result,
      0,
      Math.max(384, matchWidth),
      picture,
      signal,
    );
  stabilizeManualMask(result);
  return { match: result, ...(captured && { reference: captured }) };
}
module.exports = { grayImage, followRegion, stabilizeManualMask };
