"use strict";
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { chmod } = require("node:fs/promises");
const { digestFile } = require("./runtime-download.cjs");
const path = require("node:path");
const run = promisify(execFile);

// The Vision worker uses the first picture as time zero, just like video.frameTimes.
async function addFaceCoverage(samples, input, signal) {
  if (process.platform !== "darwin" || !input.denseFaces || !input.sourceRange)
    return;
  const { startSeconds, endSeconds } = input.sourceRange;
  if (endSeconds - startSeconds > 12) return;
  const worker = path.join(__dirname, "../native/bin/face_coverage");
  let supplemental;
  try {
    if (await digestFile(worker) !== require("../native/bin-sha256.json").face_coverage)
      throw new Error("Invalid supplemental face coverage worker");
    await chmod(worker, 0o755);
    const { stdout } = await run(
      worker,
      [input.source.path, String(startSeconds), String(endSeconds)],
      {
        signal,
        timeout: 90000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    supplemental = JSON.parse(stdout);
  } catch (error) {
    signal.throwIfAborted();
    process.stderr.write("Supplemental face coverage unavailable\n");
    return;
  }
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
module.exports = { addFaceCoverage };
