"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough, Readable } = require("node:stream");
const runner = require("../lib/process.cjs");
const setup = require("../lib/efficient-install.cjs");
const binding = require.resolve("../lib/efficient-region.cjs");
const rect = [0.2, 0.2, 0.5, 0.5];
const input = {
  displayWidth: 100,
  displayHeight: 100,
  fps: 30,
  frameCount: 6,
  region: { x: 0.2, y: 0.2, width: 0.3, height: 0.3 },
  confirm: true,
};
function script({
  edits = [
    [1, null],
    [2, rect],
  ],
  count = 2,
  confirm = true,
  final = 5,
  samples = 3,
} = {}) {
  return [
    { ready: true },
    { frame: 0, box: rect },
    { frame: 3, box: rect, confirm },
    { edits },
    { frame: final, box: rect, confirm },
    { profile: { samples, identity: { corrections: count } } },
  ];
}
async function trial(t, streams, mode = "coreml", confirm = true, abort = false) {
  const profiles = [],
    order = [],
    sent = [],
    updates = [],
    retry = [],
    ac = new AbortController();
  const runtime = {
    executable: "test-only",
    model: "model",
    home: "home",
    provider: mode,
  };
  t.mock.method(setup, "preparePrecise", async (cache, opt, provider) => {
    assert.equal(provider, "cpu");
    return { ...runtime, provider };
  });
  t.mock.method(runner, "startTool", (_exe, args) => {
    const i = order.length;
    const child = {
      stdin: new PassThrough(),
      exitCode: 0,
      stdout: Readable.from(streams[i].map((row) => JSON.stringify(row) + "\n")),
    };
    child.stdin.on("data", (msg) => sent.push(JSON.parse(msg.toString())));
    order.push(args.at(-2));
    return { child, completed: Promise.resolve() };
  });
  // The adapter binds its child-process helpers when first required.
  const saved = require.cache[binding];
  t.after(() => {
    if (saved) require.cache[binding] = saved;
    else delete require.cache[binding];
  });
  delete require.cache[binding];
  const { efficientTrack } = require(binding);
  const tracker = { runtime };
  const result = await efficientTrack(
    { ...input, confirm },
    ac.signal,
    (n) => {
      updates.push(n);
      if (abort) ac.abort();
    },
    (p) => profiles.push(p),
    tracker,
    "ffmpeg",
    (e) => retry.push(e.step),
  );
  return { result, order, profiles, sent, updates, retry, tracker };
}
test("receives intervals, anchors and hidden frames exactly once", async (t) => {
  const { result, sent, order, profiles } = await trial(t, [script()]);
  assert.deepEqual(order, ["coreml"]);
  assert.equal(result.edits[0], undefined);
  assert.equal(result.edits[1], null);
  assert.deepEqual(result.edits[2], rect);
  assert.deepEqual(
    sent.slice(1).map((a) => a.length),
    [12, 12],
  );
  assert.equal(result.offsets.length, 24);
  assert.equal(profiles.length, 1);
});
for (const [label, bad, why] of [
  ["first frame", { edits: [[0, null]] }, /Invalid visibility/],
  [
    "repeated correction",
    {
      edits: [
        [1, null],
        [1, rect],
      ],
    },
    /Invalid visibility/,
  ],
  [
    "out of order",
    {
      edits: [
        [2, null],
        [1, null],
      ],
    },
    /Invalid visibility/,
  ],
  ["future", { edits: [[4, null]] }, /Invalid visibility/],
  ["inverted", { edits: [[2, [0.3, 0.3, 0.2, 0.4]]] }, /Invalid visibility/],
  ["outside", { edits: [[2, [0, 0, 2, 0.4]]] }, /Invalid visibility/],
  ["wrong count", { edits: [[2, null]] }, /Incomplete visibility/],
  ["disabled", { edits: [[2, null]], confirm: false }, /Unexpected visibility/],
  ["lost tail", { edits: [], count: 0, final: 4 }, /Incomplete EfficientTAM/],
  ["missing sample", { edits: [], count: 0, samples: 4 }, /Incomplete EfficientTAM/],
])
  test("rejects " + label, async (t) =>
    assert.rejects(trial(t, [script(bad)], "coreml", bad.confirm ?? true), why),
  );
for (const mode of ["directml", "coreml"]) {
  test("clean CPU retry after a partially delivered " + mode + " sequence", async (t) => {
    const broken = [
      ...script({
        edits: [
          [1, rect],
          [2, null],
        ],
      }).slice(0, 4),
      { providerError: "device gone" },
    ];
    const { tracker, result, order, profiles, updates, retry } = await trial(t, [broken, script()], mode);
    assert.equal(tracker.fallback, mode + "-to-cpu");
    assert.deepEqual(order, [mode, "cpu"]);
    assert.equal(result.edits[1], null);
    assert.deepEqual(result.edits[2], rect);
    assert.equal(profiles.length, 1);
    assert.deepEqual(retry, ["retry-tracker-cpu"]);
    assert.deepEqual(updates, [1, 6]);
  });
}
test("media errors do not retry", async (t) =>
  assert.rejects(trial(t, [[{ error: "bad frame" }]]), /bad frame/));
test("cancellation does not retry", async (t) =>
  assert.rejects(trial(t, [script()], "coreml", true, true), {
    name: "AbortError",
  }));
test("no CPU retry loop", async (t) =>
  assert.rejects(
    trial(t, [[{ providerError: "no device" }], [{ providerError: "invalid CPU graph" }]]),
    /invalid CPU graph/,
  ));
