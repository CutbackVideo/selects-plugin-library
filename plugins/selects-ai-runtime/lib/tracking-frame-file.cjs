"use strict";
const { collectTool } = require("./process.cjs");
const fs = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const { trackingFrameSize } = require("./tracking-frame-size.cjs");

// The caller verifies source-relative CFR before enabling indexed reads. Write BGR
// directly to disk so workers share the decode without retaining video in RAM.
function trackingFrameFile(input, ffmpeg, directory, signal) {
  const { fps, frameCount } = input.analysis;
  const blocks = new Map();
  const writers = new AbortController();
  const writeSignal = AbortSignal.any([signal, writers.signal]);
  let width, height, stride, blockFrames, slots;

  let fullFileReady;
  const fullFile = path.join(directory, "source.bgr");

  // Decode once to temporary storage. A worker can seek directly to any
  // verified CFR frame without copying BGR through two Windows pipes.
  function prefetch(video) {
    if (fullFileReady) return;
    const size = trackingFrameSize(video.width, video.height, {
      width: 1,
      height: 1,
    });
    const bytes = size.width * size.height * 3 * frameCount;
    fullFileReady = (async () => {
      if (input.sourceRange.startSeconds !== 0 || bytes > 16 * 1024 ** 3)
        return false;
      // One Windows process at a time may grow a full-clip file. Once its
      // writer finishes, the next statfs already accounts for the bytes.
      // The OS releases the named pipe on process exit, including a crash.
      const lock = net.createServer((socket) => socket.destroy());
      await new Promise((resolve, reject) => {
        lock.once("error", reject);
        lock.listen(String.raw`\\.\pipe\selects-ai-recovery-writer-v1`, resolve);
      });
      try {
        writeSignal.throwIfAborted();
        const disk = await fs.statfs(directory);
        if (disk.bavail * disk.bsize < bytes + 8 * 1024 ** 3)
          return false;
        return await write(fullFile, 0, frameCount, size.width, size.height);
      } finally {
        await new Promise((resolve) => lock.close(resolve));
      }
    })().catch(() => false);
  }

  async function indexFor(request, w, h) {
    const first = Math.round(request.startSeconds * fps);
    if (
      !blockFrames ||
      w !== width ||
      h !== height ||
      request.fps !== fps ||
      first < 0 ||
      Math.abs(request.startSeconds * fps - first) > 1e-7 ||
      first + request.frameCount > frameCount ||
      !(await fullFileReady)
    )
      return;
    return {
      filename: fullFile,
      first: request.reverse ? first + request.frameCount - 1 : first,
      step: request.reverse ? -1 : 1,
    };
  }

  function prepare(video) {
    if (blockFrames) return;
    ({ width, height } = trackingFrameSize(video.width, video.height, {
      width: 1,
      height: 1,
    }));
    stride = width * height * 3;
    if (frameCount * stride <= 160 * 1024 * 1024) {
      blockFrames = frameCount;
      slots = 1;
      // Preserve the eager short-landscape path. Other shapes start decoding
      // only when recovery actually asks for pixels.
      if (!fullFileReady && video.width >= 960 && video.width >= video.height) {
        const block = acquire(0);
        block.users--;
      }
    } else {
      blockFrames = Math.max(
        1,
        Math.min(32, Math.floor((32 * 1024 * 1024) / stride)),
      );
      slots = 8;
    }
  }

  async function write(file, first, count, w = width, h = height) {
    const start = first / fps;
    const seek = Math.max(0, Math.floor(start) - 1);
    try {
      await collectTool(
        ffmpeg,
        [
          "-nostdin",
          "-loglevel",
          "error",
          "-y",
          "-protocol_whitelist",
          "file,pipe",
          "-format_whitelist",
          "mov,matroska,webm,avi,mpegts,mxf",
          "-ss",
          String(seek),
          "-i",
          input.source.path,
          "-map",
          "0:v:0",
          "-an",
          "-sn",
          "-dn",
          "-vf",
          `setpts=PTS-${start - seek}/TB,fps=${fps}:start_time=0:round=up,scale=${w}:${h}:flags=bilinear`,
          "-frames:v",
          String(count),
          "-pix_fmt",
          "bgr24",
          "-f",
          "rawvideo",
          file,
        ],
        { signal: writeSignal, limit: 65536 },
      );
      if ((await fs.stat(file)).size === w * h * 3 * count) return true;
    } catch {
      // collectTool has reaped the writer, so even a partial file can be removed.
    }
    await fs.rm(file, { force: true }).catch(() => {});
    return false;
  }

  function acquire(first) {
    let block = blocks.get(first);
    if (block) {
      blocks.delete(first);
    } else {
      let file;
      if (blocks.size < slots) {
        file = path.join(directory, `tracking-${blocks.size}.bgr`);
      } else {
        // A writer owns its slot until it settles even if its reader cancels.
        const idle = [...blocks].find(([, b]) => !b.users && !b.writing);
        if (!idle) return;
        blocks.delete(idle[0]);
        file = idle[1].file;
      }
      block = { file, users: 0, writing: true };
      block.ready = write(
        file,
        first,
        Math.min(blockFrames, frameCount - first),
      ).finally(() => {
        block.writing = false;
      });
    }
    blocks.set(first, block);
    block.users++;
    return block;
  }

  function frames(request, w, h, decode, fallback) {
    const first = Math.round(request.startSeconds * fps);
    if (
      !blockFrames ||
      w !== width ||
      h !== height ||
      request.fps !== fps ||
      Math.abs(request.startSeconds * fps - first) > 1e-7 ||
      first < 0 ||
      first + request.frameCount > frameCount
    )
      return fallback(request, w, h, decode);
    async function* read() {
      const step = request.reverse ? -1 : 1;
      let frame = request.reverse ? first + request.frameCount - 1 : first;
      let remaining = request.frameCount;
      while (remaining) {
        signal.throwIfAborted();
        const start = Math.floor(frame / blockFrames) * blockFrames;
        const block = acquire(start);
        if (!block) break;
        let handle;
        try {
          if (!(await block.ready)) break;
          handle = await fs.open(block.file);
          while (remaining && frame >= start && frame < start + blockFrames) {
            signal.throwIfAborted();
            const bytes = Buffer.allocUnsafeSlow(stride);
            for (let offset = 0; offset < stride; ) {
              const { bytesRead } = await handle.read(
                bytes,
                offset,
                stride - offset,
                (frame - start) * stride + offset,
              );
              if (!bytesRead) throw Error("Incomplete tracking frame");
              offset += bytesRead;
            }
            frame += step;
            remaining--;
            yield bytes;
          }
        } catch {
          signal.throwIfAborted();
          break;
        } finally {
          try {
            await handle?.close();
          } finally {
            block.users--;
          }
        }
      }
      if (remaining) {
        signal.throwIfAborted();
        const startSeconds = (request.reverse ? first : frame) / fps;
        const rest = { ...request, startSeconds, frameCount: remaining };
        yield* fallback(rest, w, h, decode) ??
          decode(startSeconds, remaining, request.reverse);
      }
    }
    return read();
  }
  function finished() {
    return Promise.all([
      fullFileReady,
      ...[...blocks.values()].map((b) => b.ready),
    ]);
  }
  return {
    prefetch,
    indexFor,
    prepare,
    frames,
    finished,
    close() {
      writers.abort();
      return finished();
    },
  };
}
module.exports = { trackingFrameFile };
