"use strict";
const fs = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const net = require("node:net");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");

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

const directory = path.resolve(__dirname, "../efficient");

async function connect(signal, python, ffmpeg) {
  const { ino, mtimeMs } = await fs.stat(path.join(directory, "worker.py"));
  const key = createHash("sha256")
    .update(JSON.stringify([directory, python, ffmpeg, ino, mtimeMs]))
    .digest("hex")
    .slice(0, 20);
  const base = "/tmp/selects-dam-" + process.getuid() + "-" + key;
  await fs.mkdir(base, { mode: 0o700 }).catch((err) => {
    if (err.code !== "EEXIST") throw err;
  });
  const info = await fs.lstat(base);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw Error("Invalid tracking worker directory");
  const address = path.join(base, "inference");
  let worker, failure;
  for (let i = 0; i < 100; i++) {
    signal.throwIfAborted();
    if (failure) throw failure;
    const socket = net.createConnection({ path: address, signal });
    try {
      await once(socket, "connect");
      return socket;
    } catch (error) {
      socket.destroy();
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
    }
    if (!worker) {
      worker = spawn(
        python,
        ["-IB", path.join(directory, "worker.py"), address, ffmpeg],
        {
          stdio: "ignore",
          detached: true,
          env: {
            ...process.env,
            PYTORCH_ENABLE_MPS_FALLBACK: "1",
            HF_HUB_OFFLINE: "1",
          },
        },
      );
      worker.on("error", (err) => {
        failure = err;
      });
      worker.unref();
    }
    await delay(50, undefined, { signal });
  }
  throw Error("Could not start the EfficientTAM worker");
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
  return box === null || (
    Array.isArray(box) && box.length === 4 &&
    box.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) &&
    box[2] > box[0] && box[3] > box[1]
  );
}

async function efficientTrack(input, signal, progress, report, python, ffmpeg) {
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
  const socket = await connect(signal, python, ffmpeg);
  socket.setTimeout(90_000, () =>
    socket.destroy(Error("Tracking worker timed out")),
  );
  const lines = createInterface({ input: socket });
  try {
    signal.throwIfAborted();
    socket.write(JSON.stringify({ ...input, rect }) + "\n");
    let last = -1,
      previous,
      count = 0,
      profile;
    for await (const line of lines) {
      signal.throwIfAborted();
      const message = JSON.parse(line);
      if (message.error) throw Error(message.error);
      if (message.profile) {
        profile = message.profile;
        break;
      }
      if (message.edits) {
        if (!input.confirm || !Array.isArray(message.edits))
          throw Error("Unexpected visibility corrections");
        for (const [frame, box] of message.edits) {
          if (!Number.isInteger(frame) || frame < Math.max(1, edits.length) ||
              frame > last || !validBox(box))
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
        if (!input.confirm || last < 0) throw Error("Unexpected visibility request");
        const boxes = interval(rect, offsets, absent, last, frame, frame === frameCount - 1);
        socket.write(JSON.stringify(boxes) + "\n");
      }
      previous = current;
      last = frame;
      if (++count % 12 === 1 || frame === frameCount - 1) progress(frame + 1);
    }
    signal.throwIfAborted();
    if (!profile || last !== frameCount - 1 || profile.samples !== count)
      throw Error("Incomplete EfficientTAM pass");
    if (input.confirm && profile.identity?.corrections !== corrections)
      throw Error("Incomplete visibility corrections");
    report(profile);
    return { offsets, absent, lost: [], uncertain: [], edits };
  } finally {
    lines.close();
    socket.destroy();
  }
}
module.exports = { efficientTrack };
