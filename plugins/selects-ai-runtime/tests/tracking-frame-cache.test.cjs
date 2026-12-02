const { test } = require("node:test");
const assert = require("node:assert/strict");
const { trackingFrameCache } = require("../lib/tracking-frame-cache.cjs");

function cacheFor(pts) {
  const input = {
    analysis: { fps: 24, frameCount: 24 },
    sourceRange: { startSeconds: 0 },
  };
  const cache = trackingFrameCache(input, new AbortController().signal);
  cache.observe({
    timestampOriginPts: 0,
    formatStartTime: 0,
    timeBase: "1/24",
    framePts: pts,
  });
  return cache;
}
const frames = Array.from({ length: 24 }, (_, i) => i);

test("overlapping forward and reverse trajectories reuse decoded frames at the same resolution", async () => {
  const cache = cacheFor(frames);
  const starts = [];
  async function* decode(time, count, reverse) {
    assert.equal(reverse, false);
    const start = Math.round(time * 24);
    starts.push(start);
    for (let i = start; i < start + count; i++) yield Buffer.alloc(3, i);
  }
  for (const reverse of [false, true]) {
    const read = cache.frames(
      { startSeconds: 10 / 24, fps: 24, frameCount: 4, reverse },
      1,
      1,
      decode,
    );
    const result = [];
    for await (const bytes of read) result.push(bytes[0]);
    assert.deepEqual(result, reverse ? [13, 12, 11, 10] : [10, 11, 12, 13]);
  }
  assert.deepEqual(starts, [0, 12]);
});

test("irregular or incomplete timestamps use the original decoder", () => {
  for (const pts of [
    frames.slice(1),
    frames.slice(0, 23),
    [0, 0, ...frames.slice(1)],
  ]) {
    assert.equal(
      cacheFor(pts).frames({ startSeconds: 0, fps: 24, frameCount: 1 }, 1, 1),
      undefined,
    );
  }
});
