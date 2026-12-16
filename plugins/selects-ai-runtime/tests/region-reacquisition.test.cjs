"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { regionAppearanceGuard } = require("../lib/region-reacquisition.cjs");
const seed = [0.45, 0.4, 0.65, 0.7],
  corner = [0, 0, 0.2, 0.3];
function frame(rects) {
  const w = 100,
    h = 100,
    gray = new Uint8Array(w * h).fill(60);
  for (const b of rects) {
    const left = Math.round(b[0] * w),
      top = Math.round(b[1] * h);
    for (let y = 0; y < 30; y++)
      for (let x = 0; x < 20; x++)
        gray[(top + y) * w + left + x] =
          ((x * 17 + y * 31 + (x ^ y) * 3) % 200) + 20;
  }
  return { w, h, gray };
}
test("rejects a drifting corner during occlusion and recovers the selected texture when it returns", () => {
  const locate = regionAppearanceGuard(frame([seed]), seed);
  assert.equal(locate(frame([seed]), seed), seed);
  for (let i = 0; i < 8; i++)
    assert.equal(locate(frame([]), corner), undefined);
  const recovered = locate(frame([seed]), corner);
  assert.ok(recovered);
  recovered.forEach((edge, i) => assert.ok(Math.abs(edge - seed[i]) < 1e-6));
});
test("a legitimate selection on the image boundary remains trackable", () => {
  const locate = regionAppearanceGuard(frame([corner]), corner);
  assert.equal(locate(frame([corner]), corner), corner);
});
test("accepts a neighboring proposal on a densely striped target", () => {
  const w = 192, h = 108;
  const proposal = [40 / w, 33 / h, 110 / w, 75 / h];
  function stripedFrame(left) {
    const gray = new Uint8Array(w * h).fill(96);
    for (let y = 0; y < 42; y++) {
      for (let x = 0; x < 70; x++) {
        const light = x < 35 ? 10 : 46;
        const shade = y < 21 ? 4 : 35;
        gray[(33 + y) * w + left + x] = 35 + light + shade + (x % 2) * 145;
      }
    }
    return { w, h, gray };
  }
  const locate = regionAppearanceGuard(stripedFrame(40), proposal);
  assert.equal(locate(stripedFrame(41), proposal), proposal);
});
