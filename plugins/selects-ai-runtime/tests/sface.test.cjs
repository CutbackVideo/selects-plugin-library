"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { alignedFace } = require("../lib/sface.cjs");
const { groupFacePortraits } = require("../lib/group-face-portraits.cjs");

test("identity landmark transform preserves SFace RGB channel order and pixel centers", () => {
  const landmarks = [
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
  ].map(([x, y]) => ({ x, y }));
  const rgb = alignedFace(landmarks, (x, y, c) => [x, y, 230][c]);
  const index = 12 * 112 + 7;
  assert.equal(rgb[index], 7.5);
  assert.equal(rgb[112 * 112 + index], 12.5);
  assert.equal(rgb[2 * 112 * 112 + index], 230);
  assert.equal(
    alignedFace(
      landmarks.map(() => ({ x: 1, y: 1 })),
      () => 123,
    ),
    undefined,
  );
});

test("reconnects separate appearances while rejecting lookalike, missing and concurrent evidence", async () => {
  const embeddings = [[1, 0], [0, 1], [1, 0], undefined, [1, 0]];
  const starts = [0, 1, 2, 3, 2];
  const tracks = starts.map((first, i) => ({
    first,
    boxes: [[i, 0, i + 1, 1]],
  }));
  const samples = Array.from({ length: 4 }, () => []);
  tracks.forEach(({ first }, i) =>
    samples[first].push({
      box: { xmin: i, ymin: 0 },
      embedding: embeddings[i],
    }),
  );
  async function* read(frames) {
    for (const f of frames)
      yield [
        f,
        {
          alignedFace: (face) => face.embedding,
          signature: () => [1, 0],
          portrait: async () => ({}),
        },
      ];
  }
  await groupFacePortraits(
    read,
    tracks,
    samples,
    1,
    1,
    new AbortController().signal,
    [0, 1, 2, 3],
    async (pixels) => pixels,
  );
  assert.deepEqual(
    tracks.map((t) => t.person),
    [0, 1, 0, 2, 3],
  );
});

test("later views reconcile groups only with independent evidence and no co-visibility", () => {
  const { reconcileFaceGroups } = require("../lib/reconcile-face-groups.cjs");
  const run = (starts, vectors) => {
    const tracks = starts.map((first, i) => ({
      first,
      person: i % 2,
      boxes: [[]],
    }));
    const evidence = vectors.map((x) => ({ embeddings: [[x]] }));
    reconcileFaceGroups(tracks, evidence, (a, b) =>
      a[0] === b[0] ? 0.8 : 0.1,
    );
    return tracks.map((t) => t.person);
  };
  assert.deepEqual(run([0, 1, 2, 3], [1, 1, 2, 2]), [0, 0, 0, 0]);
  assert.deepEqual(run([0, 1, 2, 3], [1, 1, 2, 3]), [0, 1, 0, 1]);
  assert.deepEqual(run([0, 0, 2, 3], [1, 1, 2, 2]), [0, 1, 0, 1]);
});

test("a short inset overlap joins only independently sampled, unambiguous faces", () => {
  const { reconcileFaceGroups } = require("../lib/reconcile-face-groups.cjs");
  const evaluate = (spans, repeated = false) => {
    const tracks = spans.map(([first, end, person]) => ({
      first, person, portrait: "image",
      boxes: Array.from({ length: end - first }, () => [0.2, 0.2, 0.5, 0.5]),
    }));
    const evidence = tracks.map(t => ({
      embeddings: [[1, 0], [1, 0]],
      signatureTimes: [t.first / 30, (t.first + (repeated ? 0 : 4)) / 30],
    }));
    reconcileFaceGroups(tracks, evidence, (a, b) => a[0] * b[0],
      { fps: 30, width: 640, height: 360 });
    return tracks.map(t => [t.person, Boolean(t.portrait)]);
  };
  assert.deepEqual(evaluate([[0, 35, 0], [34, 90, 1], [90, 145, 2]]),
    [[0, true], [0, false], [0, false]]);
  assert.deepEqual(evaluate([[0, 35, 0], [34, 90, 1]], true),
    [[0, true], [1, true]]);
  assert.deepEqual(evaluate([[0, 35, 0], [30, 90, 1]]),
    [[0, true], [1, true]]);
  assert.deepEqual(evaluate([[0, 35, 0], [33, 90, 1], [34, 90, 2]]),
    [[0, true], [1, true], [2, true]]);
});

test("returning close-ups require independent portraits across shots and no co-visible rival", () => {
  const { reconcileFaceGroups } = require("../lib/reconcile-face-groups.cjs");
  function ids(starts, spans, duplicate = false) {
    const tracks = spans.map(([first, person, box = [.2,.2,.5,.5]]) => ({
      first, person, boxes: Array.from({ length: 24 }, () => box),
    }));
    const evidence = tracks.map(t => ({
      signatureTimes: [t.first / 30, (t.first + (duplicate ? 0 : 12)) / 30],
      embeddings: [[1], [1]],
    }));
    reconcileFaceGroups(tracks, evidence, (a,b) => a[0] * b[0],
      { fps: 30, width: 640, height: 360, shotStarts: starts });
    return tracks.map(t => t.person);
  }
  assert.deepEqual(ids([60], [[0,0],[90,1]]), [0,0]);
  assert.deepEqual(ids([], [[0,0],[90,1]]), [0,1]);
  assert.deepEqual(ids([60], [[0,0,[.2,.2,.3,.31]],[90,1]]), [0,1]);
  assert.deepEqual(ids([60], [[0,0],[90,1]], true), [0,1]);
  assert.deepEqual(ids([60], [[0,0],[90,1],[92,2]]), [0,1,2]);
});

test("same-shot returns require independent clothing and unambiguous motion on both sides", () => {
  const { sameShotFaceLinks } = require("../lib/same-shot-face-links.cjs");
  const times = Array.from({ length: 70 }, (_, f) => f / 25);
  const red = [170, 55, 48], green = [38, 137, 68];
  function track(person, first, last, dx = 0) {
    return { first, person, boxes: Array.from({ length: last-first+1 }, (_, i) => {
      const x = .15 + (first+i)*.004 + dx;
      return [x,.3,x+.03,.345];
    }) };
  }
  const before = track(0, 0, 14), after = track(1, 40, 54);
  function links(tracks, {cut, colors, embeddings, repeated} = {}) {
    const evidence = tracks.map((t, i) => ({
      signatureTimes: [times[t.first], times[t.first+(repeated ? 0 : 1)]],
      torsos: Array(2).fill(colors?.[i] ?? red),
      embeddings: Array(2).fill(embeddings?.[i]),
    }));
    return sameShotFaceLinks(tracks, evidence, times, cut ? [cut] : [])
      .map(({before, after}) => [before.track.person, after.track.person]);
  }
  assert.deepEqual(links([before, after]), [[0, 1]]);
  assert.deepEqual(links([before, after], {cut: 30}), []);
  assert.deepEqual(links([before, after], {colors: [red, green]}), []);
  assert.deepEqual(links([before, after], {embeddings: [[1,0],[0,1]]}), []);
  assert.deepEqual(links([before, after], {embeddings: [[1,0],[.32,.947]]}), []);
  assert.deepEqual(links([before, after], {repeated: true}), []);
  assert.deepEqual(links([before, after, track(2,40,58,.006)]), []);
  assert.deepEqual(links([before, after, track(2,22,23)]), []);
  const reversed = {...after, boxes: [...after.boxes].reverse()};
  assert.deepEqual(links([before, reversed]), []);
});
