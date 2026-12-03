"use strict";
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const run = promisify(execFile);

// On Windows, decoding the common tracking size once avoids sending the same
// BGR pixels through FFmpeg pipes on every short recovery pass.
function trackingFrameFile(input, ffmpeg, directory, signal) {
  const { fps, frameCount } = input.analysis;
  const file = path.join(directory, "tracking.bgr");
  let width, height, ready;
  function prepare(video) {
    if (ready) return;
    width = 960;
    height = Math.round((width * video.height) / video.width);
    const size = width * height * 3 * frameCount;
    if (
      video.width < width ||
      video.height > video.width ||
      size > 160 * 1024 * 1024
    )
      return;
    ready = run(
      ffmpeg,
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        "mov,matroska,webm,avi,mpegts,mxf",
        "-i",
        input.source.path,
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        `setpts=PTS-0/TB,fps=${fps}:start_time=0:round=up,scale=${width}:${height}:flags=bilinear`,
        "-frames:v",
        String(frameCount),
        "-pix_fmt",
        "bgr24",
        "-f",
        "rawvideo",
        file,
      ],
      { signal, windowsHide: true },
    )
      .then(async () => (await fs.stat(file)).size === size)
      .catch(() => false);
  }
  function frames(request, w, h, decode, fallback) {
    const first = Math.round(request.startSeconds * fps);
    if (
      !ready ||
      w !== width ||
      h !== height ||
      request.fps !== fps ||
      Math.abs(request.startSeconds * fps - first) > 1e-7 ||
      first < 0 ||
      first + request.frameCount > frameCount
    )
      return fallback(request, w, h, decode);
    const stride = w * h * 3;
    async function* read() {
      let handle,
        i = 0;
      try {
        if (await ready) {
          handle = await fs.open(file);
          for (; i < request.frameCount; i++) {
            signal.throwIfAborted();
            const frame =
              first + (request.reverse ? request.frameCount - i - 1 : i);
            const bytes = Buffer.allocUnsafeSlow(stride);
            for (let offset = 0; offset < stride; ) {
              const { bytesRead } = await handle.read(
                bytes,
                offset,
                stride - offset,
                frame * stride + offset,
              );
              if (!bytesRead) throw Error("Incomplete tracking frame");
              offset += bytesRead;
            }
            yield bytes;
          }
        }
      } catch {
        signal.throwIfAborted();
      } finally {
        await handle?.close();
      }
      if (i < request.frameCount) {
        signal.throwIfAborted();
        yield* decode(
          (request.reverse ? first : first + i) / fps,
          request.frameCount - i,
          request.reverse,
        );
      }
    }
    return read();
  }
  return { prepare, frames, finished: () => ready };
}
module.exports = { trackingFrameFile };
