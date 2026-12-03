"use strict";
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");

function startNanoTrack(args, signal) {
  return spawn(
    path.join(
      __dirname,
      "../native/bin",
      "selects-nanotrack" + (process.platform === "win32" ? ".exe" : ""),
    ),
    args.map(String),
    {
      cwd: path.join(__dirname, "../models"),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      signal,
    },
  );
}

function persistentWorker(signal) {
  const child = startNanoTrack(["--stream"], signal);
  const lines = createInterface({ input: child.stdout });
  const output = lines[Symbol.asyncIterator]();
  // A canceled or exited worker can also fail an in-flight pipe write.
  child.stdin.on("error", () => {});
  child.on("error", () => child.kill());
  const closed = new Promise((resolve) => child.once("close", resolve));
  const write = (bytes) =>
    new Promise((resolve, reject) => {
      child.stdin.write(bytes, (error) => (error ? reject(error) : resolve()));
    });

  async function send(args, frames) {
    const expected = args[0] * args[1] * args[6] * 3;
    let bytes = 0;
    await write(args.join(" ") + "\n");
    for await (const chunk of frames) {
      bytes += chunk.length;
      if (bytes > expected) throw Error("Unexpected tracking pixels");
      await write(chunk);
    }
    if (bytes !== expected) throw Error("Incomplete tracking pixels");
  }

  async function* boxes() {
    for (;;) {
      const next = await output.next();
      if (next.done) throw Error("Tracking worker exited before finishing");
      if (next.value === "done") return;
      yield next.value;
    }
  }

  async function track(args, frames, readBoxes, cancel) {
    const input = send(args, frames).catch((error) => {
      child.kill();
      throw error;
    });
    const result = readBoxes(boxes());
    try {
      const [, rows] = await Promise.all([input, result]);
      return rows;
    } catch (error) {
      cancel();
      child.kill();
      await Promise.allSettled([input, result, closed]);
      throw error;
    }
  }

  return {
    track,
    stop() {
      child.kill();
      return closed;
    },
  };
}

// A face-analysis job already bounds recovery concurrency. Retain at most
// three idle workers so parallel probes never share mutable DNN state.
function nanoTrackPool(signal) {
  const idle = [];
  const workers = new Set();
  function stop(worker) {
    return worker.stop().finally(() => workers.delete(worker));
  }
  return {
    async track(args, frames, readBoxes, cancel) {
      signal.throwIfAborted();
      const worker = idle.pop() ?? persistentWorker(signal);
      workers.add(worker);
      try {
        const result = await worker.track(args, frames, readBoxes, cancel);
        if (idle.length < 3) idle.push(worker);
        else await stop(worker);
        return result;
      } catch (error) {
        await stop(worker);
        throw error;
      }
    },
    async close() {
      await Promise.all([...workers].map(stop));
    },
  };
}

module.exports = { startNanoTrack, nanoTrackPool };
