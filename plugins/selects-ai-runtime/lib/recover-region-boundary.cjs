const {
  referencePatch,
  findBoxAppearance,
} = require("./region-appearance.cjs");
exports.recoverBoundaryFrames = recoverBoundaryFrames;
/** Only extend a confirmed boundary seed through consecutive matching pictures. */
async function recoverBoundaryFrames(box, first, width, picture, signal) {
  const motion = box.motion;
  if (!motion?.review.length) return;
  const unresolved = new Set(motion.review);
  const index = (f) => (f - motion.first) * 4;
  for (const direction of [-1, 1]) {
    let frame = box.anchor + direction;
    while (
      index(frame) >= 0 &&
      index(frame) < motion.bounds.length &&
      !unresolved.has(frame)
    )
      frame += direction;
    if (!unresolved.has(frame)) continue;
    const last = frame - direction,
      i = index(last),
      rect = motion.bounds.slice(i, i + 4);
    const blob = await picture(last - first, width);
    if (!blob) continue;
    const reference = referencePatch(blob, rect);
    let previous = rect;
    while (unresolved.has(frame)) {
      signal.throwIfAborted();
      const blob = await picture(frame - first, width);
      if (!blob) break;
      const match = findBoxAppearance(reference, blob);
      if (
        !match ||
        Math.abs(match[0] - previous[0]) > (rect[2] - rect[0]) * 0.45 ||
        Math.abs(match[1] - previous[1]) > (rect[3] - rect[1]) * 0.45
      )
        break;
      motion.bounds.splice(index(frame), 4, ...match);
      unresolved.delete(frame);
      previous = match;
      frame += direction;
    }
  }
  motion.review = motion.review.filter((f) => unresolved.has(f));
}
