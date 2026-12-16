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

test("manual mask preserves tracked size and the drawn anchor across a gap", async () => {
  const { followRegion } = require("../lib/follow-region.cjs");
  const rect = [0.25, 0.25, 0.75, 0.5];
  const { match } = await followRegion(
    { seed: { anchor: 2, rect }, frameCount: 5, fps: 24, matchWidth: 192 },
    {
      track: async ({ reverse }) => ({
        offsets: [
          0, 0, 0, 0,
          0, 0, 0, 0,
          ...(reverse ? [-0.25, 0, -0.25, -0.125] : [0.125, 0, 0.125, 0.125]),
        ],
        lost: [], absent: [], uncertain: [1],
      }),
    },
  );
  assert.deepEqual(match.motion.bounds, [
    0, 0.25, 0.25, 0.375, -1, -1, -1, -1,
    ...rect, -1, -1, -1, -1, 0.375, 0.25, 1, 0.625,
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
