const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  referencePatch,
  findBoxAppearance,
} = require("../lib/region-appearance.cjs");
test("reacquires a textured target and rejects flat backgrounds", () => {
  const gray = new Uint8Array(64 * 40).fill(235);
  for (let y = 10; y < 20; y++)
    for (let x = 32; x < 42; x++)
      gray[y * 64 + x] = (x * x + y * 31 + x * y) % 255;
  const image = { gray, w: 64, h: 40 },
    rect = [0.5, 0.25, 42 / 64, 0.5];
  const ref = referencePatch(image, rect);
  assert.deepEqual(findBoxAppearance(ref, image), rect);
  assert.equal(
    findBoxAppearance(ref, {
      ...image,
      gray: new Uint8Array(gray.length).fill(235),
    }),
    undefined,
  );
});

test("manual mask keeps its drawn size before and after a tracking gap", async () => {
  const { followRegion } = require("../lib/follow-region.cjs");
  const rect = [0.25, 0.25, 0.75, 0.5];
  const { match } = await followRegion(
    { seed: { anchor: 2, rect }, frameCount: 5, fps: 24, matchWidth: 192 },
    {
      track: async ({ reverse }) => ({
        offsets: [0, 0, 0, 0, 0, 0, 0, 0, reverse ? -0.25 : 0.25, 0, -0.25, -0.125],
        lost: [], absent: [], uncertain: [1],
      }),
    },
  );
  assert.deepEqual(match.motion.bounds, [
    0, 0.1875, 0.5, 0.4375, -1, -1, -1, -1,
    ...rect, -1, -1, -1, -1, 0.375, 0.1875, 0.875, 0.4375,
  ]);
});

test("damps alternating center noise and follows steady motion without lag", async () => {
  const { followRegion } = require("../lib/follow-region.cjs");
  const rect = [0.25, 0.25, 0.5, 0.75];
  const steps = [0, 1, 0, 1, 0, 4, 8, 12];
  const { match } = await followRegion(
    { seed: { anchor: 0, rect }, frameCount: steps.length, fps: 24, matchWidth: 192 },
    { track: async () => ({
      offsets: steps.flatMap(x => [x / 128, -x / 128, 0, 0]),
      lost: [], uncertain: [],
    }) },
  );
  for (const [frame, delta] of [[0, 0], [1, 0.5], [2, 0.5], [3, 0.5], [6, 8], [7, 12]]) {
    assert.deepEqual(match.motion.bounds.slice(frame * 4, frame * 4 + 4),
      rect.map((value, i) => value + (i % 2 ? -delta : delta) / 128));
  }
});

test("manual sampling keeps the seed and final frame across reverse decode windows", () => {
  const { countSamples } = require("../lib/manual-tracking-samples.cjs");
  for (let total = 1; total <= 25; total++) {
    for (let stride = 1; stride <= 6; stride++) {
      const expected = Array.from({ length: total }, (_, frame) => frame)
        .filter(frame => frame % stride === 0 || frame === total - 1);
      for (let first = 0; first < total; first++) {
        for (let count = 1; count <= total - first; count++) {
          assert.equal(countSamples(first, count, total, stride),
            expected.filter(frame => first <= frame && frame < first + count).length);
        }
      }
    }
  }
});

test("manual tracking interpolates uneven endpoints and keeps uncertain spans hidden", () => {
  const { expandSamples } = require("../lib/manual-tracking-samples.cjs");
  const sample = uncertain => ({ offsets: [0, 3, 6, 8].flatMap(x => [x, x, 0, 0]), uncertain });
  const centers = t => t.offsets.filter((_, i) => i % 4 === 0);
  const full = expandSamples(sample([]), 9, 3);
  assert.deepEqual(centers(full), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(expandSamples(sample([1]), 9, 3).uncertain, [1, 2, 3, 4, 5]);
  const missingTail = expandSamples(sample([3]), 9, 3);
  assert.deepEqual(missingTail.uncertain, [7, 8]);
  assert.deepEqual(missingTail.lost, [7]);
  assert.deepEqual(centers(expandSamples(sample([2]), 9, 3)), [0, 1, 2, 3, 0, 0, 0, 0, 8]);
});

test("a local occlusion preserves the scene and a return can resume verification", () => {
  const { manualShotContinuity } = require("../lib/manual-shot-continuity.cjs");
  const original = Buffer.alloc(64 * 36 * 3, 48);
  const covered = Buffer.from(original);
  for (let row = 9; row < 21; row++) covered.fill(180, (row * 64 + 18) * 3, (row * 64 + 32) * 3);
  const other = Buffer.alloc(original.length, 212);
  const check = manualShotContinuity();
  assert.deepEqual([original, covered, original, other, other, original]
    .map(image => check(image, 64, 36)), [true, true, true, false, false, true]);
});
