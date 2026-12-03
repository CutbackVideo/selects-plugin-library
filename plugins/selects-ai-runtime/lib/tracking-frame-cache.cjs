"use strict";
const { readTrackingBlock } = require("./tracking-frame-block.cjs");

// Consecutive, zero-origin CFR samples have the same pixels in every CSRT
// request, regardless of the seed box or direction. Cache only those pixels.
function trackingFrameCache(input, signal) {
  const { fps, frameCount } = input.analysis;
  let verified = 0;
  function observe(video) {
    if (
      video.timestampOriginPts !== 0 ||
      video.formatStartTime !== 0 ||
      input.sourceRange.startSeconds !== 0 ||
      !Number.isSafeInteger(fps)
    )
      return;
    const [num, den] = video.timeBase.split("/").map(Number);
    let previous;
    for (const pts of video.framePts) {
      const frame = (pts * num * fps) / den;
      if (
        !Number.isSafeInteger(frame) ||
        frame > verified ||
        (previous !== undefined && frame !== previous + 1)
      ) {
        verified = -Infinity;
        return;
      }
      previous = frame;
      if (frame === verified) verified++;
    }
  }
  const blocks = new Map();
  const budget = 96 * 1024 * 1024;
  let retained = 0;
  const pending = new Map();
  async function reuseBlock(key, load) {
    const hit = blocks.get(key);
    if (hit) {
      blocks.delete(key);
      blocks.set(key, hit);
      return hit;
    }
    if (pending.has(key)) return pending.get(key);
    const work = load()
      .then((block) => {
        if (block.size <= budget) {
          while (retained + block.size > budget) {
            const [oldKey, old] = blocks.entries().next().value;
            blocks.delete(oldKey);
            retained -= old.size;
          }
          blocks.set(key, block);
          retained += block.size;
        }
        return block;
      })
      .finally(() => pending.delete(key));
    pending.set(key, work);
    return work;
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
    // Keep room for a second scale when large Windows decodes compete for the cache.
    const compact =
      process.platform === "win32" && frameCount * stride > budget / 2;
    // A decoded window can be shared by up to three concurrent gap checks.
    const blockSize = compact
      ? Math.max(
          1,
          Math.min(Math.ceil(fps * 3), Math.floor(budget / 3 / stride)),
        )
      : Math.max(1, Math.min(12, Math.floor((16 * 1024 * 1024) / stride)));
    async function* read() {
      let previousStart, block;
      for (let i = 0; i < request.frameCount; i++) {
        signal.throwIfAborted();
        const frame =
          first + (request.reverse ? request.frameCount - 1 - i : i);
        const start = frame - (frame % blockSize);
        const count = Math.min(blockSize, frameCount - start);
        let bytes;
        try {
          if (start !== previousStart) {
            block = await reuseBlock([width, height, start].join("/"), () =>
              readTrackingBlock(
                decode(start / fps, count, false),
                count,
                stride,
                compact,
              ),
            );
            previousStart = start;
          }
          bytes = await block.frame(frame - start);
        } catch {
          signal.throwIfAborted();
          // An unreadable prefetched frame can be outside the requested range.
          const remaining = request.frameCount - i;
          yield* decode(
            (request.reverse ? first : frame) / fps,
            remaining,
            request.reverse,
          );
          return;
        }
        yield bytes;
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
