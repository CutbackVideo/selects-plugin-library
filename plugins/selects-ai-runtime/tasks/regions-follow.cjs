"use strict";
const { execFile } = require("node:child_process");
const run = require("node:util").promisify(execFile);
const { grayImage, followRegion } = require("../lib/follow-region.cjs");
const { trackRegion } = require("./regions-track.cjs");
async function follow(input, ffmpeg, signal) {
  const { fps, displayWidth, displayHeight } = input.follow;
  // Reference matching can seed another clip. Within the clip, verify NanoTrack against the selected appearance.
  return followRegion({ ...input.follow, repair: false }, {
    signal,
    async picture(frame, w) {
      const h = Math.max(1, Math.round((w * displayHeight) / displayWidth));
      const { stdout } = await run(
        ffmpeg,
        [
          "-nostdin",
          "-loglevel",
          "error",
          "-protocol_whitelist",
          "file,pipe",
          "-ss",
          String(input.sourceRange.startSeconds + frame / fps),
          "-i",
          input.source.path,
          "-map",
          "0:v:0",
          "-frames:v",
          "1",
          "-vf",
          "scale=" + w + ":" + h + ":flags=bilinear",
          "-pix_fmt",
          "rgb24",
          "-f",
          "rawvideo",
          "pipe:1",
        ],
        { signal, encoding: "buffer", maxBuffer: w * h * 3 + 65536 },
      );
      return stdout.length === w * h * 3 ? grayImage(stdout, w, h, 3) : null;
    },
    track: ({ startSeconds, ...tracking }) =>
      trackRegion(
        {
          source: input.source,
          sourceRange: {
            startSeconds: input.sourceRange.startSeconds + startSeconds,
          },
          tracking: { ...tracking, checkAppearance: true },
        },
        ffmpeg,
        signal,
        () => {},
      ),
  });
}
module.exports = { follow };
