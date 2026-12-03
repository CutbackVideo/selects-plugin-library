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
