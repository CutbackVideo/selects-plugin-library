"use strict";
async function readBlock(chunks, size) {
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  for await (const chunk of chunks) {
    if (offset + chunk.length > size)
      throw Error("Unexpected tracking frame data");
    offset += chunk.copy(bytes, offset);
  }
  if (offset !== size) throw Error("Incomplete tracking frame block");
  return bytes;
}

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
    const blockSize = Math.max(
      1,
      Math.min(12, Math.floor((16 * 1024 * 1024) / stride)),
    );
    async function* read() {
      for (let i = 0; i < request.frameCount; i++) {
        signal.throwIfAborted();
        const frame =
          first + (request.reverse ? request.frameCount - 1 - i : i);
        const start = frame - (frame % blockSize);
        const count = Math.min(blockSize, frameCount - start);
        const key = [width, height, start].join("/");
        let entry = blocks.get(key);
        if (entry) blocks.delete(key);
        else {
          const size = count * stride;
          while (blocks.size && retained + size > budget) {
            const [oldest, block] = blocks.entries().next().value;
            blocks.delete(oldest);
            retained -= block.size;
          }
          const bytes = readBlock(decode(start / fps, count, false), size);
          entry = { bytes, size };
          retained += size;
        }
        blocks.set(key, entry);
        let bytes;
        try {
          bytes = await entry.bytes;
        } catch (error) {
          signal.throwIfAborted();
          if (blocks.get(key) === entry) {
            blocks.delete(key);
            retained -= entry.size;
          }
          // An unreadable prefetched frame can be outside the requested range.
          const remaining = request.frameCount - i;
          yield* decode(
            (request.reverse ? first : frame) / fps,
            remaining,
            request.reverse,
          );
          return;
        }
        const offset = (frame - start) * stride;
        yield bytes.subarray(offset, offset + stride);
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
