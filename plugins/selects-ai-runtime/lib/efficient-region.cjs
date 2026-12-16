"use strict";
const path = require("node:path");
const { createInterface } = require("node:readline");
const { startTool } = require("./process.cjs");
const { preparePrecise } = require("./efficient-install.cjs");
const { boxAt } = require("./track-box.cjs");
const { stabilizeManualMask } = require("./follow-region.cjs");

// The new sample fixes all centers up to (but excluding) itself. Include one
// neighbor on either side so the result is identical to timeline smoothing.
function interval(rect, offsets, absent, last, frame, final) {
  const first = Math.max(0, last - 1);
  const motion = { first, bounds: [] };
  for (let j = first; j <= frame; j++) {
    if (j === 0) motion.bounds.push(...rect);
    else if (absent.has(j)) motion.bounds.push(-1, -1, -1, -1);
    else motion.bounds.push(...boxAt(rect, offsets, j));
  }
  stabilizeManualMask({ motion, anchor: 0 });
  return motion.bounds.slice((last - first) * 4, final ? undefined : -4);
}

class ProviderFailure extends Error {}

async function efficientTrack(
  input,
  signal,
  progress,
  report,
  tracker,
  ffmpeg,
  emit,
) {
  const options = { signal, emit };
  tracker.runtime ??= await preparePrecise(tracker.cache, options);
  let high = 0;
  const update = (frame) => {
    if (frame <= high) return;
    high = frame;
    progress(frame);
  };
  const run = () =>
    trackPass(input, signal, update, report, tracker.runtime, ffmpeg);
  try {
    return await run();
  } catch (error) {
    signal.throwIfAborted();
    if (
      !(error instanceof ProviderFailure) ||
      tracker.runtime.provider === "cpu"
    )
      throw error;
    // Drop the incomplete pass, including its visibility edits and model state.
    // Never downgrade an accurate request to NanoTrack.
    tracker.fallback = tracker.runtime.provider + "-to-cpu";
    emit?.({ step: "retry-tracker-cpu" });
    tracker.runtime = await preparePrecise(tracker.cache, options, "cpu");
    return run();
  }
}

// Preserve the seed and leave gaps unfilled. For small objects that have
// shrunk on both axes, include a limited margin for uncertain mask edges.
function bounds(box, region) {
  if (!box) return null;
  const [x, y, r, b] = box;
  const w = r - x,
    h = b - y;
  const shrink = Math.max(w / region.width, h / region.height);
  const fraction = Math.max(0, Math.min(0.1, (0.8 - shrink) * 0.4));
  const dx = Math.min(0.007, w * fraction);
  const dy = Math.min(0.012, h * fraction);
  return [
    Math.max(0, x - dx),
    Math.max(0, y - dy),
    Math.min(1, r + dx),
    Math.min(1, b + dy),
  ];
}

function validBox(box) {
  return (
    box === null ||
    (Array.isArray(box) &&
      box.length === 4 &&
      box.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) &&
      box[2] > box[0] &&
      box[3] > box[1])
  );
}

async function trackPass(input, signal, progress, report, runtime, ffmpeg) {
  const { region, frameCount } = input;
  const { x, y, width, height } = region;
  const rect = [x, y, x + width, y + height];
  const offsets = new Float64Array(frameCount * 4);
  const absent = new Set();
  const edits = [];
  let corrections = 0;
  function append(frame, box) {
    if (!box) absent.add(frame);
    const [l, t, r, b] = box ?? rect;
    const dx = l - x,
      dy = t - y;
    offsets.set([dx, dy, r - rect[2] - dx, b - rect[3] - dy], frame * 4);
  }
  const { executable, home, model, provider } = runtime;
  const { child, completed } = startTool(
    executable,
    [
      "-IBS",
      "-X",
      "utf8",
      path.resolve(__dirname, "../efficient/worker.py"),
      home,
      model,
      provider,
      ffmpeg,
    ],
    { signal, stdin: true },
  );
  // The worker can exit before a confirmation is sent. Its close status
  // and final frame count determine whether the pass may be committed.
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout });
  // On first use Core ML can spend several minutes compiling the encoder.
  // Once the model is ready, enforce the normal idle deadline.
  const stop = () => child.kill("SIGKILL");
  let timer = setTimeout(stop, provider === "coreml" ? 300_000 : 90_000);
  try {
    signal.throwIfAborted();
    child.stdin.write(JSON.stringify({ ...input, rect }) + "\n");
    let last = -1,
      previous,
      count = 0,
      profile;
    for await (const line of lines) {
      signal.throwIfAborted();
      timer.refresh();
      const message = JSON.parse(line);
      if (message.ready) {
        clearTimeout(timer);
        timer = setTimeout(stop, 90_000);
        continue;
      }
      if (message.providerError)
        throw new ProviderFailure(message.providerError);
      if (message.error) throw Error(message.error);
      if (message.profile) {
        profile = message.profile;
        break;
      }
      if (message.edits) {
        if (!input.confirm || !Array.isArray(message.edits))
          throw Error("Unexpected visibility corrections");
        for (const [frame, box] of message.edits) {
          if (
            !Number.isInteger(frame) ||
            frame < Math.max(1, edits.length) ||
            frame > last ||
            !validBox(box)
          )
            throw Error("Invalid visibility correction");
          edits[frame] = box;
          corrections++;
        }
        continue;
      }
      const { frame, box } = message;
      if (
        !Number.isInteger(frame) ||
        frame <= last ||
        frame >= frameCount ||
        (last === -1 && frame !== 0) ||
        !validBox(box)
      )
        throw Error("Invalid EfficientTAM sample");
      const current = bounds(box, region);
      for (let j = last + 1; j < frame; j++) {
        const t = (j - last) / (frame - last);
        append(
          j,
          previous &&
            current &&
            previous.map((v, k) => v + t * (current[k] - v)),
        );
      }
      append(frame, frame ? current : rect);
      if (message.confirm) {
        if (!input.confirm || last < 0)
          throw Error("Unexpected visibility request");
        const boxes = interval(
          rect,
          offsets,
          absent,
          last,
          frame,
          frame === frameCount - 1,
        );
        child.stdin.write(JSON.stringify(boxes) + "\n");
      }
      previous = current;
      last = frame;
      if (++count % 12 === 1 || frame === frameCount - 1) progress(frame + 1);
    }
    signal.throwIfAborted();
    try {
      await completed;
    } catch (error) {
      signal.throwIfAborted();
      throw new ProviderFailure(error.message);
    }
    if (!profile || last !== frameCount - 1 || profile.samples !== count)
      throw Error("Incomplete EfficientTAM pass");
    if (input.confirm && profile.identity?.corrections !== corrections)
      throw Error("Incomplete visibility corrections");
    report(profile);
    return { offsets, absent, lost: [], uncertain: [], edits };
  } finally {
    clearTimeout(timer);
    lines.close();
    if (child.exitCode === null) child.kill("SIGKILL");
    await completed.catch(() => {});
  }
}
module.exports = { efficientTrack };
