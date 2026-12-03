const { test } = require("node:test");
const assert = require("node:assert/strict");
const { trackingFrameCache } = require("../lib/tracking-frame-cache.cjs");

function cacheFor(pts, fps = 24, timeBase = "1/24000") {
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
  const cache = cacheFor(frames.map(frame => frame * 1000));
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

test("container offsets require an aligned video clock and an explicit opt-in", () => {
  const video = {
    rotation: 0, timestampOriginPts: 48000, formatStartTime: 2,
    timeBase: "1/24000", framePts: frames.map(frame => frame * 1000),
  };
  const input = { analysis: { fps: 24, frameCount: 24 }, sourceRange: { startSeconds: 0 } };
  function aligned(changes, allowOffset = true) {
    const cache = trackingFrameCache(input, new AbortController().signal, allowOffset);
    cache.observe({ ...video, ...changes });
    return cache.frameAligned;
  }
  assert.equal(aligned({}), true);
  assert.equal(aligned({}, false), false);
  assert.equal(aligned({ formatStartTime: 1.99 }), false);
  assert.equal(aligned({ rotation: 90 }), false);
  assert.equal(aligned({ framePts: video.framePts.filter(pts => pts !== 5000) }), false);
});

test("irregular or incomplete timestamps use the original decoder", () => {
  for (const pts of [
    frames.slice(1),
    frames.slice(0, 23),
    [0, 0, ...frames.slice(1)],
  ]) {
    assert.equal(
      cacheFor(pts.map(frame => frame * 1000)).frames({ startSeconds: 0, fps: 24, frameCount: 1 }, 1, 1),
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

test("disk-backed recovery shares forward and reverse reads across block boundaries", async (t) => {
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const { tmpdir } = require("node:os");
  const { createHash } = require("node:crypto");
  const { trackingFrameFile } = require("../lib/tracking-frame-file.cjs");
  const run = promisify(execFile);
  const ffmpeg = process.env.FFMPEG ?? "ffmpeg";
  try {
    await run(ffmpeg, ["-version"]);
  } catch (error) {
    if (error.code === "ENOENT") return t.skip("FFmpeg is unavailable");
    throw error;
  }
  const dir = await fs.mkdtemp(path.join(tmpdir(), "recovery-pixels-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = { path: path.join(dir, "pictures.mp4") };
  const fps = 24000 / 1001,
    width = 960,
    height = 540,
    frameCount = 120;
  await run(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=960x540:rate=24000/1001",
    "-frames:v",
    String(frameCount),
    "-c:v",
    "mpeg4",
    "-q:v",
    "9",
    source.path,
  ]);
  const cache = trackingFrameFile(
    { source, analysis: { fps, frameCount } },
    ffmpeg,
    dir,
    new AbortController().signal,
  );
  cache.prepare({ width, height });
  const first = 18,
    count = 7,
    startSeconds = first / fps;
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const stride = width * height * 3;
  const { stdout } = await run(
    ffmpeg,
    [
      "-v",
      "error",
      "-i",
      source.path,
      "-vf",
      `setpts=PTS-${startSeconds}/TB,fps=${fps}:start_time=0:round=up,scale=960:540:flags=bilinear`,
      "-frames:v",
      String(count),
      "-pix_fmt",
      "bgr24",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: stride * (count + 1) },
  );
  const direct = Array.from({ length: count }, (_, i) =>
    hash(stdout.subarray(i * stride, (i + 1) * stride)),
  );
  async function read(reverse) {
    const result = [];
    for await (const bytes of cache.frames(
      { startSeconds, fps, frameCount: count, reverse },
      width,
      height,
      undefined,
      () => assert.fail("unexpected fallback"),
    ))
      result.push(hash(bytes));
    return result;
  }
  const [forward, backward] = await Promise.all([read(false), read(true)]);
  assert.deepEqual(forward, direct);
  assert.deepEqual(backward, [...direct].reverse());
  await cache.finished();
  assert.equal(
    (await fs.readdir(dir)).filter((f) => f.endsWith(".bgr")).length,
    2,
  );
});

test("one-tick clips use per-request decoding at a rounded trim", async (t) => {
  const run = require("node:util").promisify(require("node:child_process").execFile);
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const { probeVideo } = require("../lib/video.cjs");
  const ffmpeg = process.env.FFMPEG ?? "ffmpeg";
  const ffprobe = process.env.FFPROBE ?? "ffprobe";
  try {
    await Promise.all([run(ffmpeg, ["-version"]), run(ffprobe, ["-version"])]);
  } catch (error) {
    if (error.code === "ENOENT") return t.skip("FFmpeg tools unavailable");
    throw error;
  }
  const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "trim-clock-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "coarse.mp4");
  await run(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=24",
    "-frames:v", "24", "-c:v", "mpeg4", "-video_track_timescale", "24", "-output_ts_offset", "2", file]);
  const input = { source: { path: file }, sourceRange: { startSeconds: 0, endSeconds: 1 },
    analysis: { fps: 24, frameCount: 24 } };
  const { signal } = new AbortController();
  const video = await probeVideo({ tools: { ffprobe } }, { task: "faces.detect", input }, signal);
  const cache = trackingFrameCache(input, signal, true);
  cache.observe(video);
  const request = { startSeconds: 5 / 24, frameCount: 3, fps: 24 };
  assert.equal(cache.frameAligned, false);
  assert.equal(cache.frames(request, 96, 64), undefined);
  async function pixels(startSeconds, count) {
    const { stdout } = await run(ffmpeg, ["-v", "error", "-ss", "0", "-i", file, "-vf",
      `setpts=PTS-${startSeconds}/TB,fps=24:start_time=0:round=up,scale=96:64:flags=bilinear`,
      "-frames:v", String(count), "-pix_fmt", "bgr24", "-f", "rawvideo", "pipe:1"], { encoding: "buffer" });
    return stdout;
  }
  const [whole, trimmed] = await Promise.all([pixels(0, 12), pixels(request.startSeconds, 3)]);
  const stride = 96 * 64 * 3;
  assert.equal(trimmed.length, 3 * stride);
  assert.equal(trimmed.equals(whole.subarray(5 * stride, 8 * stride)), false);
});

test("an incomplete disk block is removed before fallback reads", async (t) => {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const { trackingFrameFile } = require("../lib/tracking-frame-file.cjs");
  const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "partial-block-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const block = path.join(dir, "tracking-0.bgr");
  await fs.writeFile(block, Buffer.alloc(16));
  const cache = trackingFrameFile({ source: { path: path.join(dir, "missing.mp4") },
    analysis: { fps: 24, frameCount: 24 } }, path.join(dir, "missing-decoder"), dir, new AbortController().signal);
  cache.prepare({ width: 64, height: 48 });
  let fallbackUsed = false;
  const fallback = async function* () {
    fallbackUsed = true;
    await assert.rejects(fs.stat(block), { code: "ENOENT" });
    yield Buffer.alloc(64 * 48 * 3);
  };
  for await (const frame of cache.frames({ startSeconds: 0, frameCount: 1, fps: 24 }, 64, 48, null, fallback))
    assert.equal(frame.length, 64 * 48 * 3);
  assert.ok(fallbackUsed);
  await cache.close();
});

test("concurrent trackers share each cold frame in both directions", async () => {
  const wanted = frames.slice(4, 16);
  for (const firstReverse of [false, true]) {
    const cache = cacheFor(frames.map(frame => frame * 1000));
    const calls = [];
    async function* decode(time, count, reverse) {
      calls.push(count);
      const first = Math.round(time * 24);
      for (let i = 0; i < count; i++)
        yield Buffer.alloc(3, first + (reverse ? count - i - 1 : i));
    }
    async function read(reverse) {
      const request = { startSeconds: 4 / 24, frameCount: 12, fps: 24, reverse };
      const pixels = await Array.fromAsync(cache.frames(request, 1, 1, decode));
      assert.deepEqual(pixels, (reverse ? wanted.toReversed() : wanted).map(i => Buffer.alloc(3, i)));
    }
    await Promise.all([read(firstReverse), read(!firstReverse), read(firstReverse)]);
    assert.deepEqual(calls, [12]);
  }
});

test("a canceled waiter leaves the decoder running and an early reader exit releases its range", async () => {
  const cache = cacheFor(frames.map(frame => frame * 1000));
  const request = { startSeconds: 0, frameCount: 3, fps: 24 };
  const calls = [];
  async function* decode(time, count, reverse) {
    const first = Math.round(time * 24);
    calls.push([first, count]);
    for (let i = 0; i < count; i++)
      yield Buffer.alloc(3, first + (reverse ? count - i - 1 : i));
  }
  const owner = cache.frames(request, 1, 1, decode);
  assert.deepEqual((await owner.next()).value, Buffer.alloc(3, 0));
  const cancel = new AbortController();
  const backward = { ...request, reverse: true };
  const waiting = cache.frames(backward, 1, 1, decode, cancel.signal).next();
  cancel.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.deepEqual((await owner.next()).value, Buffer.alloc(3, 1));
  const retry = Array.fromAsync(cache.frames(backward, 1, 1, decode));
  await owner.return();
  assert.deepEqual(await retry, [2, 1, 0].map(i => Buffer.alloc(3, i)));
  assert.deepEqual(calls, [[0, 3], [2, 1]]);
});

test("preparing recovery or rejecting an incompatible ROI starts no disk writer", async (t) => {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const { trackingFrameFile } = require("../lib/tracking-frame-file.cjs");
  const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "unused-recovery-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // Even a failed attempt would remove this pre-existing partial block.
  const sentinel = path.join(dir, "tracking-0.bgr");
  await fs.writeFile(sentinel, "untouched");
  const cache = trackingFrameFile({
    source: { path: path.join(dir, "unused.mp4") },
    sourceRange: { startSeconds: 0 }, analysis: { fps: 24, frameCount: 12 },
  }, path.join(dir, "missing-ffmpeg"), dir, new AbortController().signal);
  cache.prepare({ width: 960, height: 540 });
  assert.equal(await cache.indexFor({ fps: 24, startSeconds: 0, frameCount: 1 }, 640, 360), undefined);
  await cache.close();
  assert.deepEqual(await fs.readdir(dir), ["tracking-0.bgr"]);
  assert.equal(await fs.readFile(sentinel, "utf8"), "untouched");
});
