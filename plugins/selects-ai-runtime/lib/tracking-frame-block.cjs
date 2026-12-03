"use strict";
const { promisify } = require("node:util");
const { zstdCompress, zstdDecompress, constants } = require("node:zlib");
const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

// Only a frame-aligned request can use either indexed pixel store.
function trackingFrameRange(request, { fps, frameCount }) {
  const position = request.startSeconds * fps;
  const start = Math.round(position);
  if (
    request.fps !== fps ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    Math.abs(position - start) > 1e-7 ||
    start + request.frameCount > frameCount
  )
    return;
  return {
    first: request.reverse ? start + request.frameCount - 1 : start,
    step: request.reverse ? -1 : 1,
  };
}

async function* splitTrackingFrames(chunks, count, stride) {
  let frames = 0;
  let filled = 0;
  let frame;
  for await (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.length) {
      if (frames === count) throw Error("Unexpected tracking frame data");
      frame ??= Buffer.allocUnsafeSlow(stride);
      const take = Math.min(stride - filled, chunk.length - offset);
      chunk.copy(frame, filled, offset, offset + take);
      offset += take;
      filled += take;
      if (filled !== stride) continue;
      yield frame;
      frames++;
      frame = undefined;
      filled = 0;
    }
  }
  if (filled || frames !== count) throw Error("Incomplete tracking frame block");
}

async function packTrackingFrame(frame) {
  const packed = await compress(frame, {
    params: { [constants.ZSTD_c_compressionLevel]: -2 },
    chunkSize: Math.max(64, Math.min(frame.length, 256 * 1024)),
  });
  // Retain only the encoded bytes, without the rest of the zlib slab.
  const stored = Buffer.allocUnsafeSlow(packed.length);
  packed.copy(stored);
  return stored;
}

function unpackTrackingFrame(frame, stride) {
  return decompress(frame, {
    maxOutputLength: stride,
    chunkSize: Math.max(64, stride + 1),
  });
}

function trackingReverseWindowSize(stride) {
  return Math.max(1, Math.min(96, Math.floor((32 * 1024 * 1024) / stride)));
}

module.exports = {
  trackingFrameRange,
  trackingReverseWindowSize,
  splitTrackingFrames,
  packTrackingFrame,
  unpackTrackingFrame,
};
