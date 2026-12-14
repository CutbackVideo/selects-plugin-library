exports.trackBox = trackBox;
exports.boxAt = boxAt;
function boxAt([x, y, right, bottom], offsets, j) {
  const [dx, dy, dw, dh] = offsets.slice(j * 4, j * 4 + 4);
  return [x + dx, y + dy, right + dx + dw, bottom + dy + dh];
}
async function trackBox(
  track,
  path,
  displayWidth,
  displayHeight,
  fps,
  frames,
  firstSourceFrame,
  box,
  direction,
  signal,
) {
  const [x, y, right, bottom] = box.rect;
  if (box.anchor < firstSourceFrame || box.anchor >= firstSourceFrame + frames)
    throw Error("Box anchor is outside this range");
  const first = direction === "after" ? box.anchor : firstSourceFrame,
    last = direction === "before" ? box.anchor : firstSourceFrame + frames - 1;
  const bounds = Array((last - first + 1) * 4).fill(-1),
    review = new Set();
  bounds.splice((box.anchor - first) * 4, 4, ...box.rect);
  for (const end of [first, last]) {
    if (end === box.anchor) continue;
    const reverse = end < box.anchor;
    const count = Math.abs(end - box.anchor) + 1;
    const result = await track(
      {
        path,
        displayWidth,
        displayHeight,
        fps,
        startSeconds: (Math.min(box.anchor, end) - firstSourceFrame) / fps,
        frameCount: count,
        reverse,
        region: { x, y, width: right - x, height: bottom - y },
      },
      signal,
    );
    if (!result || result.offsets.length !== count * 4)
      throw Error("Region tracking failed");
    const lost = Math.min(...result.lost, Infinity),
      absent = new Set(result.absent);
    const uncertain = new Set([
      ...(result.review ?? []),
      ...(result.uncertain ?? []),
    ]);
    for (let j = 1; j < count; j++) {
      const f = box.anchor + (reverse ? -j : j);
      if (j >= lost || uncertain.has(j) || absent.has(j)) {
        review.add(f);
        continue;
      }
      bounds.splice((f - first) * 4, 4, ...boxAt(box.rect, result.offsets, j));
    }
  }
  return {
    ...box,
    motion: { first, bounds, review: [...review].sort((a, b) => a - b) },
  };
}
