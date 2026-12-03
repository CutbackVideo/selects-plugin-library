"use strict";
const { promisify } = require("node:util");
const { zstdCompress, zstdDecompress, constants } = require("node:zlib");
const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

// Pack each frame separately so backward tracking can read it without inflating its neighbors.
async function readTrackingBlock(chunks, count, stride, compact) {
  const frames = [];
  let size = 0,
    filled = 0,
    frame;
  for await (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.length) {
      if (frames.length === count)
        throw Error("Unexpected tracking frame data");
      frame ??= Buffer.allocUnsafeSlow(stride);
      const take = Math.min(stride - filled, chunk.length - offset);
      chunk.copy(frame, filled, offset, offset + take);
      offset += take;
      filled += take;
      if (filled !== stride) continue;
      let stored = frame;
      if (compact) {
        const packed = await compress(frame, {
          params: { [constants.ZSTD_c_compressionLevel]: -2 },
          chunkSize: Math.max(64, Math.min(stride, 256 * 1024)),
        });
        // zlib can return a slice of a larger slab. Retain only the encoded bytes.
        stored = Buffer.allocUnsafeSlow(packed.length);
        packed.copy(stored);
      } else {
        frame = undefined;
      }
      frames.push(stored);
      size += stored.length;
      filled = 0;
    }
  }
  if (filled || frames.length !== count)
    throw Error("Incomplete tracking frame block");
  return {
    size,
    frame: compact
      ? (index) =>
          decompress(frames[index], {
            maxOutputLength: stride,
            chunkSize: Math.max(64, stride + 1),
          })
      : (index) => frames[index],
  };
}
module.exports = { readTrackingBlock };
