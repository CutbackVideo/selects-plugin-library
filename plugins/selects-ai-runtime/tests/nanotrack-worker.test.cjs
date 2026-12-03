const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const { test } = require("node:test");
const { nanoTrackPool, startNanoTrack } = require("../lib/nanotrack-worker.cjs");

const bundled =
  (process.platform === "darwin" && process.arch === "arm64") ||
  (process.platform === "win32" && process.arch === "x64");

async function readBoxes(lines) {
  const rows = [];
  for await (const line of lines) rows.push(line);
  return rows;
}

function* makeFrames([width, height, x, y, w, h, count]) {
  for (let f = 0; f < count; f++) {
    const pixels = Buffer.alloc(width * height * 3, 60);
    for (let row = y; row < y + h; row++) {
      for (let col = x; col < x + w; col++) {
        const i = (row * width + col + f) * 3;
        pixels[i] = (row * 11 + col * 3) % 256;
        pixels[i + 1] = (row * 7 + col * 13) % 256;
      }
    }
    yield pixels;
  }
}

test("a reused NanoTrack worker starts each trajectory with a fresh template", { skip: !bundled }, async () => {
  const { signal } = new AbortController();
  const pool = nanoTrackPool(signal);
  try {
    for (const args of [
      [128, 128, 25, 25, 40, 45, 6],
      [160, 120, 82, 18, 36, 48, 7],
      [128, 128, 25, 25, 40, 45, 6],
    ]) {
      const child = startNanoTrack(args, signal);
      const closed = once(child, "close");
      const rows = readBoxes(createInterface({ input: child.stdout }));
      child.stdin.end(Buffer.concat([...makeFrames(args)]));
      assert.deepEqual(await closed, [0, null]);
      const expected = await rows;
      assert.equal(expected.length, args[6]);
      assert.notEqual(expected[1], "-");
      const actual = await pool.track(args, makeFrames(args), readBoxes, () => {});
      assert.deepEqual(actual, expected);
    }
  } finally {
    await pool.close();
  }
});

test("a short frame stream drops the worker before the next trajectory", { skip: !bundled }, async () => {
  const pool = nanoTrackPool(new AbortController().signal);
  const args = [128, 128, 25, 25, 40, 45, 3];
  try {
    await assert.rejects(
      pool.track(args, [Buffer.alloc(16)], readBoxes, () => {}),
      /Incomplete tracking pixels/,
    );
    const rows = await pool.track(args, makeFrames(args), readBoxes, () => {});
    assert.equal(rows.length, 3);
    assert.equal(rows[0], "25 25 40 45");
  } finally {
    await pool.close();
  }
});

test("Windows indexed trajectories match forward, reverse and partial-file retry", {
  skip: process.platform !== "win32" || !bundled,
}, async (t) => {
  const fs = require("node:fs/promises");
  const os = require("node:os");
  const path = require("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nanotrack-"));
  const filename = path.join(dir, "frames-\u00e9.bgr");
  const args = [128, 128, 25, 25, 40, 45, 6];
  const pixels = [...makeFrames(args)];
  await fs.writeFile(filename, Buffer.concat(pixels));
  const { signal } = new AbortController();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [first, step, file] of [[0, 1, filename], [5, -1, filename], [0, 1, filename + ".short"]]) {
    const ordered = step === 1 ? pixels : [...pixels].reverse();
    const truncated = file !== filename;
    if (truncated) await fs.writeFile(file, pixels[0]);
    const plain = nanoTrackPool(signal);
    const indexed = nanoTrackPool(signal, () => ({ filename: file, first, step }));
    let replayed = false;
    function* fallback() {
      replayed = true;
      yield* ordered;
    }
    try {
      const expected = await plain.track(args, ordered, readBoxes, () => {});
      const actual = await indexed.track(args, fallback(), readBoxes, () => {});
      assert.deepEqual(actual, expected);
      assert.equal(replayed, truncated);
    } finally {
      await Promise.all([plain.close(), indexed.close()]);
    }
  }
});
