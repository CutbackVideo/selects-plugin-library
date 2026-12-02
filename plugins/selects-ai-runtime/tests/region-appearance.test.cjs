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
