const { test } = require("node:test");
const assert = require("node:assert/strict");
const { trackingFrameCache } = require("../lib/tracking-frame-cache.cjs");

function cacheFor(pts, fps = 24, timeBase = "1/24") {
  const input = {
    analysis: { fps, frameCount: 24 },
    sourceRange: { startSeconds: 0 },
  };
  const cache = trackingFrameCache(input, new AbortController().signal);
  cache.observe({
    timestampOriginPts: 0,
    formatStartTime: 0,
    timeBase,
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
  assert.deepEqual(starts, [10]);
});

test("fractional rates reuse frames only with exact constant PTS spacing", async () => {
  for (const rate of [24000, 30000]) {
    const fps = rate / 1001;
    const timeBase = "1/" + rate;
    const pts = frames.map((frame) => frame * 1001);
    const request = { startSeconds: 10 / fps, fps, frameCount: 4, reverse: true };
    const cache = cacheFor(pts, fps, timeBase);
    const starts = [];
    async function* decode(time, count, reverse) {
      const start = Math.round(time * fps);
      starts.push(start);
      for (let i = 0; i < count; i++)
        yield Buffer.alloc(3, start + (reverse ? count - 1 - i : i));
    }
    for (let i = 0; i < 2; i++) {
      const pixels = [];
      for await (const frame of cache.frames(request, 1, 1, decode))
        pixels.push(frame[0]);
      assert.deepEqual(pixels, [13, 12, 11, 10]);
    }
    assert.deepEqual(starts, [10]);
    assert.equal(cacheFor(pts, Math.round(fps), timeBase).frameAligned, false);
    pts[12]++;
    assert.equal(cacheFor(pts, fps, timeBase).frameAligned, false);
  }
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

test("compressed tracking frames preserve pixels across pipe chunks and reverse reads", async () => {
  const { splitTrackingFrames, packTrackingFrame, unpackTrackingFrame } = require("../lib/tracking-frame-block.cjs");
  const stride = 513,
    pixels = Buffer.from(
      Array.from({ length: stride * 3 }, (_, i) => (i * 37) % 251),
    );
  const chunks = [
    pixels.subarray(0, 311),
    pixels.subarray(311, 1041),
    pixels.subarray(1041),
  ];
  const frames = [];
  for await (const frame of splitTrackingFrames(chunks, 3, stride))
    frames.push(await packTrackingFrame(frame));
  for (const i of [2, 0, 1])
    assert.deepEqual(
      await unpackTrackingFrame(frames[i], stride),
      pixels.subarray(i * stride, (i + 1) * stride),
    );
  await assert.rejects(async () => {
    for await (const frame of splitTrackingFrames(chunks, 4, stride)) void frame;
  }, /Incomplete/);
});
