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
