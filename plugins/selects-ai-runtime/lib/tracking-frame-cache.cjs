"use strict";
const {
  splitTrackingFrames,
  trackingReverseWindowSize,
  packTrackingFrame,
  unpackTrackingFrame,
} = require("./tracking-frame-block.cjs");

// Frame PTS from probeVideo are relative to the first displayed picture.
function trackingFrameCache(input, signal, allowContainerOffset = false) {
  const { fps, frameCount } = input.analysis;
  let verified = 0;
  function observe(video) {
    const [num, den] = video.timeBase.split("/").map(Number);
    const ticksPerFrame = Math.round(den / (num * fps));
    const frameDuration = num * ticksPerFrame;
    const alignedOrigin =
      (video.timestampOriginPts === 0 && video.formatStartTime === 0) ||
      (allowContainerOffset &&
        video.rotation === 0 &&
        Number.isSafeInteger(video.timestampOriginPts) &&
        video.timestampOriginPts > 0 &&
        Math.abs(video.timestampOriginPts * num / den - video.formatStartTime) < 1e-7);
    if (
      !alignedOrigin ||
      input.sourceRange.startSeconds !== 0 ||
      !Number.isSafeInteger(frameDuration) ||
      // At one tick per frame, FFmpeg can round a per-request setpts trim
      // to the adjacent picture. A whole-clip index cannot reproduce it.
      ticksPerFrame < 2 ||
      den / frameDuration !== fps
    ) {
      verified = -Infinity;
      return false;
    }
    let previous;
    for (const pts of video.framePts) {
      const frame = pts / ticksPerFrame;
      if (
        !Number.isSafeInteger(frame) ||
        frame < 0 ||
        frame > verified ||
        (previous !== undefined && frame !== previous + 1)
      ) {
        verified = -Infinity;
        return false;
      }
      previous = frame;
      if (frame === verified) verified++;
    }
    return verified > 0;
  }

  const cached = new Map();
  const budget = 96 * 1024 * 1024;
  let retained = 0;
  function store(key, pixels) {
    if (cached.has(key) || pixels.length > budget) return;
    while (retained + pixels.length > budget) {
      const [oldKey, oldPixels] = cached.entries().next().value;
      cached.delete(oldKey);
      retained -= oldPixels.length;
    }
    cached.set(key, pixels);
    retained += pixels.length;
  }

  function frames(request, width, height, decode) {
    const first = Math.round(request.startSeconds * fps);
    if (
      verified < frameCount ||
      request.fps !== fps ||
      first < 0 ||
      Math.abs(request.startSeconds * fps - first) > 1e-7 ||
      first + request.frameCount > frameCount
    )
      return;
    const stride = width * height * 3;
    const compact =
      process.platform === "win32" && frameCount * stride > budget / 2;
    const step = request.reverse ? -1 : 1;
    const limit = request.reverse
      ? trackingReverseWindowSize(stride)
      : request.frameCount;
    const row = width + "/" + height + "/";

    // Decode consecutive misses together, without prefilling entire blocks for
    // short tracks or forcing a fresh seek at each forward block boundary.
    async function* read() {
      let frame = request.reverse ? first + request.frameCount - 1 : first;
      let remaining = request.frameCount;
      while (remaining > 0) {
        signal.throwIfAborted();
        const key = row + frame;
        const hit = cached.get(key);
        if (hit) {
          cached.delete(key);
          cached.set(key, hit);
          yield compact ? await unpackTrackingFrame(hit, stride) : hit;
          remaining--;
          frame += step;
          continue;
        }
        let count = 1;
        while (
          count < remaining &&
          count < limit &&
          !cached.has(row + (frame + count * step))
        )
          count++;
        const start = request.reverse ? frame - count + 1 : frame;
        const chunks = decode(start / fps, count, request.reverse);
        for await (const pixels of splitTrackingFrames(chunks, count, stride)) {
          store(row + frame, compact ? await packTrackingFrame(pixels) : pixels);
          yield pixels;
          frame += step;
          remaining--;
        }
      }
    }
    return read();
  }
  return {
    observe,
    frames,
    get frameAligned() {
      return verified >= frameCount;
    },
  };
}
module.exports = { trackingFrameCache };
