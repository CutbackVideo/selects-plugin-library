"use strict";
const { execFile } = require("node:child_process");
const run = require("node:util").promisify(execFile);
const { grayImage, followRegion } = require("../lib/follow-region.cjs");
const { trackRegion } = require("./regions-track.cjs");
const efficient = require("../lib/efficient-region.cjs");
// The prepared model pack determines the engine. Keep this decision local to
// the tracking job so the desktop worker needs no ambient environment flags.
function selectTracker({ direction, seed, frameCount, fps }, { efficientPython }) {
  if (!efficientPython)
    return { engine: "nanotrack", verification: "not-applicable" };
  let verification = "enabled";
  if (direction === "before" || seed?.anchor !== 0) verification = "direction";
  else if (fps < 24 || fps > 30) verification = "frame-rate";
  else if (frameCount < 2) verification = "single-frame";
  return { engine: "efficienttam-dam", verification, python: efficientPython };
}

async function follow(
  input,
  ffmpeg,
  signal,
  progress = () => {},
  report = () => {},
  tracker,
) {
  const { fps, displayWidth, displayHeight } = input.follow;
  let finishedFrames = 0;
  // Both engines share cross-clip matching, the seed, and timeline stabilization.
  const confirm = tracker.verification === "enabled";
  let edits;
  const result = await followRegion(
    { ...input.follow, repair: false },
    {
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
      async track({ startSeconds, ...tracking }) {
        const notify = (completed) =>
          progress(
            Math.min(input.follow.frameCount, finishedFrames + completed),
          );
        const result = tracker.python
          ? await efficient.efficientTrack(
              {
                ...tracking,
                confirm,
                path: input.source.path,
                startSeconds: input.sourceRange.startSeconds + startSeconds,
              },
              signal,
              notify,
              report,
              tracker.python,
              ffmpeg,
            )
          : await trackRegion(
              {
                source: input.source,
                sourceRange: {
                  startSeconds: input.sourceRange.startSeconds + startSeconds,
                },
                tracking: { ...tracking, checkAppearance: true },
              },
              ffmpeg,
              signal,
              notify,
            );
        if (result.edits) edits = result.edits;
        finishedFrames += tracking.frameCount - 1; // Both directions share the seed.
        return result;
      },
    },
  );
  if (edits?.length) {
    const { motion } = result.match;
    // Only forward passes seeded at frame zero are eligible. Apply changes
    // after smoothing, without changing the position of a neighboring box.
    motion.review = [];
    for (let j = 0; j < motion.bounds.length; j += 4) {
      const box = edits[j / 4];
      if (box !== undefined)
        motion.bounds.splice(j, 4, ...(box ?? [-1, -1, -1, -1]));
      if (motion.bounds[j] < 0) motion.review.push(j / 4);
    }
  }
  return result;
}
module.exports = { follow, selectTracker };
