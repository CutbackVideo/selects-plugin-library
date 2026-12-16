const test = require("node:test");
const assert = require("node:assert/strict");
const efficient = require("../lib/efficient-region.cjs");
const { follow, selectTracker } = require("../tasks/regions-follow.cjs");

test("visibility edits use the final timeline, update review, and leave the seed intact", async (t) => {
  const rect = [.2, .2, .6, .5];
  const recovered = [.4, .1, .7, .5];
  const config = {
    seed: { anchor: 0, rect }, direction: "after", frameCount: 4,
    matchWidth: 192, fps: 30, displayWidth: 640, displayHeight: 360,
  };
  const seen = [];
  t.mock.method(efficient, "efficientTrack", async (input, signal, notify, report, tracker, ffmpeg) => {
    assert.equal(tracker.cache, "cache");
    assert.equal(ffmpeg, "/Selects App/bin/ffmpeg");
    seen.push(input.confirm);
    const edits = input.confirm ? [, null, recovered] : [];
    report(input.confirm ? { identity: { corrections: 2 } } : {});
    return { edits, offsets: Array(4 * input.frameCount).fill(0), absent: [2], lost: [] };
  });
  const run = (overrides = {}) => {
    const followInput = { ...config, trackingMode: "accurate", ...overrides };
    return follow(
      { follow: followInput, source: { path: "fixture" }, sourceRange: { startSeconds: 1 } },
      "/Selects App/bin/ffmpeg", new AbortController().signal, undefined, undefined,
      selectTracker(followInput, { trackerCache: "cache" }),
    );
  };
  assert.deepEqual(selectTracker(config, {}), {
    engine: "nanotrack", verification: "not-applicable",
  });
  const prepared = { trackerCache: "cache" };
  assert.equal(selectTracker(config, prepared).engine, "nanotrack");
  assert.equal(selectTracker({ ...config, trackingMode: "fast" }, prepared).engine, "nanotrack");
  assert.throws(() => selectTracker({ ...config, trackingMode: "accurate" }, {}));
  assert.throws(() => selectTracker({ ...config, trackingMode: "other" }, prepared));
  const { match } = await run();
  assert.deepEqual(match.motion.review, [1]);
  assert.deepEqual(match.motion.bounds.slice(0, 12), [...rect, -1, -1, -1, -1, ...recovered]);
  assert.deepEqual((await run({ direction: "all" })).match, match);
  await run({ frameCount: 241 });
  await run({ direction: "before", seed: { anchor: 3, rect } });
  await run({ fps: 60 });
  await run({ seed: { anchor: 1, rect } });
  assert.deepEqual(seen, [true, true, true, false, false, false]);
});
