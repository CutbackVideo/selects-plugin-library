"use strict";
const { collectTool } = require("./process.cjs");
const { chmod } = require("node:fs/promises");
const { digestFile } = require("./runtime-download.cjs");
const path = require("node:path");

// The Vision worker uses the first picture as time zero, just like video.frameTimes.
async function readFaceCoverage(input, signal) {
  if (process.platform !== "darwin" || !input.denseFaces || !input.sourceRange)
    return;
  const { startSeconds, endSeconds } = input.sourceRange;
  if (endSeconds - startSeconds > 12) return;
  const worker = path.join(__dirname, "../native/bin/face_coverage");
  try {
    if (
      (await digestFile(worker)) !==
      require("../native/bin-sha256.json").face_coverage
    )
      throw new Error("Invalid supplemental face coverage worker");
    await chmod(worker, 0o755);
    // The native watchdog starts after this worker acquires a Vision slot.
    const stdout = await collectTool(
      worker,
      [input.source.path, String(startSeconds), String(endSeconds)],
      { signal, limit: 8 * 1024 * 1024 },
    );
    return JSON.parse(stdout);
  } catch (error) {
    if (signal.aborted) return;
    process.stderr.write("Supplemental face coverage unavailable\n");
    return;
  }
}

// Prefetch only the small Vision measurement arrays. YuNet, shared frame
// caches and output writes still consume one window at a time in source order.
async function* prefetchFaceCoverage(
  windows,
  source,
  signal,
  read = readFaceCoverage,
) {
  const cancel = new AbortController();
  const workerSignal = AbortSignal.any([signal, cancel.signal]);
  const queue = [];
  function fill() {
    while (queue.length < 4) {
      workerSignal.throwIfAborted();
      const next = windows.next();
      if (next.done) break;
      const window = next.value;
      const coverage = read(
        { source, sourceRange: window.range, denseFaces: true },
        workerSignal,
      );
      queue.push({ ...window, coverage });
    }
  }
  try {
    fill();
    while (queue.length) {
      yield queue[0];
      queue.shift();
      fill();
    }
  } finally {
    cancel.abort();
    await Promise.allSettled(queue.map(({ coverage }) => coverage));
  }
}

function mergeFaceCoverage(samples, supplemental) {
  if (!supplemental) return;
  let index = 0;
  for (const sample of samples) {
    const time = sample.sourceTimeSeconds;
    while (
      index + 1 < supplemental.length &&
      Math.abs(supplemental[index + 1].sourceTimeSeconds - time) <
        Math.abs(supplemental[index].sourceTimeSeconds - time)
    )
      index++;
    const match = supplemental[index];
    if (match && Math.abs(match.sourceTimeSeconds - time) <= 0.001)
      sample.coverage = match.faces;
  }
}
module.exports = { readFaceCoverage, mergeFaceCoverage, prefetchFaceCoverage };
