"use strict";
const { spawn } = require("node:child_process");
const { stat } = require("node:fs/promises");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { pipeline } = require("node:stream/promises");
const { startNanoTrack } = require("../lib/nanotrack-worker.cjs");
const REGION_TRACK_MAX_FRAMES = 1000000;
const {
  countSamples,
  expandSamples,
} = require("../lib/manual-tracking-samples.cjs");

const { trackingFrameSize } = require("../lib/tracking-frame-size.cjs");
const {
  trackingReverseWindowSize,
} = require("../lib/tracking-frame-block.cjs");
function exited(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(Error("Tracking process exited: " + code)),
    );
  });
}

function valid(r) {
  const { region: b } = r;
  return (
    typeof r.path === "string" &&
    path.isAbsolute(r.path) &&
    [r.displayWidth, r.displayHeight].every(
      (n) => Number.isInteger(n) && n > 0 && n <= 65536,
    ) &&
    Number.isFinite(r.startSeconds) &&
    r.startSeconds >= 0 &&
    (r.reverse === undefined || typeof r.reverse === "boolean") &&
    Number.isFinite(r.fps) &&
    r.fps > 0 &&
    r.fps <= 1000 &&
    Number.isInteger(r.frameCount) &&
    r.frameCount > 0 &&
    r.frameCount <= REGION_TRACK_MAX_FRAMES &&
    b &&
    [b.x, b.y, b.width, b.height].every(Number.isFinite) &&
    b.x >= 0 &&
    b.y >= 0 &&
    b.width > 0 &&
    b.height > 0 &&
    b.x + b.width <= 1.000001 &&
    b.y + b.height <= 1.000001
  );
}

async function track(ffmpeg, r, signal, progress, cachedFrames, pool) {
  if (!valid(r) || !(await stat(r.path)).isFile())
    throw Error("Invalid tracking input");
  signal.throwIfAborted();
  const controller = pool && new AbortController();
  if (controller) signal = AbortSignal.any([signal, controller.signal]);
  const { width, height } = trackingFrameSize(
    r.displayWidth,
    r.displayHeight,
    r.region,
  );
  const x = Math.min(width - 1, Math.round(r.region.x * width));
  const y = Math.min(height - 1, Math.round(r.region.y * height));
  const w = Math.max(
    1,
    Math.min(width - x, Math.round(r.region.width * width)),
  );
  const h = Math.max(
    1,
    Math.min(height - y, Math.round(r.region.height * height)),
  );
  const stride = r.checkAppearance
    ? Math.min(6, Math.max(1, Math.round(r.fps / 10)))
    : 1;
  // Decode a short lead-in so fractional trim points include the frame already on screen.
  async function* decode(startSeconds, count, reverse, sampleOffset = 0) {
    const sampleCount = countSamples(sampleOffset, count, r.frameCount, stride);
    if (!sampleCount) return;
    const seek = Math.max(0, Math.floor(startSeconds) - 1);
    const scale = "scale=" + width + ":" + height + ":flags=bilinear";
    const filter = [
      "setpts=PTS-" + (startSeconds - seek) + "/TB",
      "fps=" + r.fps + ":start_time=0:round=up",
      ...(stride === 1 || reverse ? [scale] : []),
      ...(reverse ? ["trim=end_frame=" + count, "reverse"] : []),
      ...(stride > 1
        ? [
            `select=not(mod(n+${sampleOffset}\\,${stride}))+eq(n+${sampleOffset}\\,${r.frameCount - 1})`,
            ...(reverse ? [] : [scale]),
          ]
        : []),
    ].join(",");
    const decoder = spawn(
      ffmpeg,
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        "mov,matroska,webm,avi,mpegts,mxf",
        "-ss",
        String(seek),
        "-i",
        r.path,
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        filter,
        "-frames:v",
        String(sampleCount),
        ...(stride > 1 ? ["-fps_mode", "passthrough"] : []),
        "-pix_fmt",
        "bgr24",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, signal },
    );
    const done = exited(decoder);
    void done.catch(() => {});
    try {
      yield* decoder.stdout;
      await done;
    } finally {
      decoder.kill();
    }
  }
  async function* frames(
    startSeconds = r.startSeconds,
    frameCount = r.frameCount,
    reverse = r.reverse,
  ) {
    // Reverse bounded decoded windows while keeping one trajectory alive.
    const limit = reverse
      ? trackingReverseWindowSize(width * height * 3)
      : frameCount;
    for (let remaining = frameCount; remaining > 0; ) {
      const count = Math.min(limit, remaining);
      remaining -= count;
      yield* decode(
        startSeconds + (reverse ? remaining / r.fps : 0),
        count,
        reverse,
        frameCount - remaining - count,
      );
    }
  }
  const startWorker = (x, y, w, h, count) =>
    startNanoTrack([width, height, x, y, w, h, count], signal);
  if (r.checkAppearance) {
    const { trackManualRegion } = require("../lib/manual-region-tracker.cjs");
    const sampled = await trackManualRegion(
      frames(),
      width,
      height,
      { ...r, frameCount: countSamples(0, r.frameCount, r.frameCount, stride) },
      startWorker,
      (n) => progress(Math.min(r.frameCount, (n - 1) * stride + 1)),
      signal,
    );
    return expandSamples(sampled, r.frameCount, stride);
  }
  async function readBoxes(lines) {
    const offsets = [],
      uncertain = [],
      review = [];
    let previous = [0, 0, 0, 0],
      lastObserved = -1;
    for await (const line of lines) {
      const i = offsets.length / 4;
      if (i >= r.frameCount) throw Error("Unexpected tracking frame");
      if (line === "-") uncertain.push(i);
      else {
        if (line.startsWith("? ")) {
          for (let j = 1 + 12 * Math.floor((i - 1) / 12); j <= i; j++)
            review.push(j);
        }
        const box = line.replace(/^\? /, "").split(" ").map(Number);
        if (box.length !== 4 || !box.every(Number.isSafeInteger))
          throw Error("Invalid tracking box");
        previous = [
          (box[0] - x) / width,
          (box[1] - y) / height,
          (box[2] - w) / width,
          (box[3] - h) / height,
        ];
        lastObserved = i;
      }
      offsets.push(...previous);
      if ((i + 1) % 8 === 0 || i + 1 === r.frameCount) progress(i + 1);
    }
    if (offsets.length !== r.frameCount * 4)
      throw Error("Incomplete tracking output");
    return {
      offsets,
      uncertain,
      review,
      lost: lastObserved === r.frameCount - 1 ? [] : [lastObserved + 1],
    };
  }
  const pixels = cachedFrames?.(r, width, height, frames, signal) ?? frames();
  if (pool) {
    return pool.track(
      [width, height, x, y, w, h, r.frameCount],
      pixels,
      readBoxes,
      () => controller.abort(),
      r,
    );
  }
  const tracker = startWorker(x, y, w, h, r.frameCount);
  try {
    const [, , result] = await Promise.all([
      exited(tracker),
      pipeline(pixels, tracker.stdin, { signal }),
      readBoxes(createInterface({ input: tracker.stdout })),
    ]);
    return result;
  } finally {
    tracker.kill();
  }
}

function trackRegion(input, ffmpeg, signal, progress, cachedFrames, pool) {
  return track(
    ffmpeg,
    {
      ...input.tracking,
      path: input.source.path,
      startSeconds: input.sourceRange.startSeconds,
    },
    signal,
    progress,
    cachedFrames,
    pool,
  );
}
module.exports = { trackRegion };
