const { it } = require("node:test");
const assert = require("node:assert/strict");
const {
  groupFaceAppearances,
  normalizeFaceSamples,
  shortFaceGapCoverage,
} = require("../lib/face-appearances.cjs");
const {
  interpolateFaceGuardGaps,
} = require("../lib/interpolate-face-guard-gaps.cjs");
const { protectUnassignedFaces } = require("../lib/face-coverage-only.cjs");
function face(score, edge = 16) {
  return {
    score,
    box: { xmin: 100, ymin: 100, xmax: 100 + edge, ymax: 100 + edge },
  };
}
function groupSamples(samples, width, height, times) {
  return groupFaceAppearances(
    normalizeFaceSamples(samples, width, height),
    times,
  );
}
it("keeps observed small faces across three distinct frames with a reliable peak", () => {
  const frames = [[face(0.45)], [face(0.66)], [face(0.43)], [], [face(0.5)]];
  const tracks = groupSamples(frames, 960, 540, [0, 0.04, 0.08, 0.12, 0.16]);
  assert.deepEqual(
    tracks.map((t) => [t.first, t.boxes.length]),
    [[0, 3]],
  );
  const repeated = groupSamples(frames, 960, 540, [0, 0, 0.04, 0.04, 0.08]);
  assert.deepEqual(repeated, []);
});
it("preserves single strong detections without accepting weak large faces or low-scoring clutter", () => {
  const frames = [
    [face(0.45)],
    [face(0.82)],
    [],
    [face(0.59)],
    [face(0.6)],
    [face(0.62)],
    [],
    [face(0.7, 90)],
    [face(0.7, 90)],
    [face(0.7, 90)],
  ];
  assert.deepEqual(
    groupSamples(
      frames,
      960,
      540,
      frames.map((_, i) => i / 25),
    ).map((t) => [t.first, t.boxes.length]),
    [[1, 1]],
  );
});
it("interpolates a short dropout between the same unambiguous face observations", () => {
  const left = face(0.9, 20);
  const right = { ...left, box: { ...left.box, xmin: 104, xmax: 124 } };
  const frames = [[left], [left], [], [], [right], [right]];
  const times = [0, 0.04, 0.06, 0.12, 0.16, 0.2];
  const tracks = groupSamples(frames, 960, 540, times);
  tracks[1].person = tracks[0].person;
  const verified = shortFaceGapCoverage(tracks, times, () => true);
  assert.equal(verified.verified.length, 1);
  assert.equal(verified.verified[0].first, 2);
  assert.ok(
    Math.abs(verified.verified[0].boxes[0][0] * 960 - (100 + 4 / 6)) < 0.005,
  );
  assert.ok(
    Math.abs(verified.verified[0].boxes[1][0] * 960 - (100 + (4 * 2) / 3)) <
      0.005,
  );
  const uncertain = shortFaceGapCoverage(tracks, times, () => false);
  assert.deepEqual(uncertain.verified, []);
  assert.deepEqual(uncertain.coverageOnly[0].boxes, verified.verified[0].boxes);
});
it("leaves the face cards separate when another face occupies the dropout", () => {
  const anchor = face(0.91, 20);
  const crossing = { ...anchor, box: { ...anchor.box, xmin: 111, xmax: 131 } };
  const frames = [[anchor], [anchor], [], [crossing], [], [anchor], [anchor]];
  const tracks = groupSamples(
    frames,
    960,
    540,
    frames.map((_, i) => i / 25),
  );
  assert.deepEqual(
    tracks.map((track) => [track.first, track.boxes.length]),
    [
      [0, 2],
      [3, 1],
      [5, 2],
    ],
  );
  assert.deepEqual(
    shortFaceGapCoverage(
      tracks,
      frames.map((_, i) => i / 25),
      () => true,
    ),
    { verified: [], coverageOnly: [] },
  );
});
it("keeps long gaps and gaps with repeated anchor source frames open", () => {
  const anchor = [face(0.92)];
  const frames = [anchor, anchor, [], anchor, anchor];
  const analyze = (sourceTimes) =>
    shortFaceGapCoverage(
      groupSamples(frames, 960, 540, sourceTimes),
      sourceTimes,
      () => true,
    );
  assert.deepEqual(analyze([0, 0.04, 0.12, 0.21, 0.25]).coverageOnly, []);
  assert.deepEqual(analyze([0, 0, 0.04, 0.08, 0.12]).coverageOnly, []);
});
it("continues adjacent faces only when a competing match is clearly weaker", () => {
  const at = (offset) => {
    const detected = face(0.92, 20);
    return {
      ...detected,
      box: { ...detected.box, xmin: 100 + offset, xmax: 120 + offset },
    };
  };
  const trackLengths = (previous, next) =>
    groupSamples([previous, next], 960, 540, [0, 0.04]).map(
      ({ boxes }) => boxes.length,
    );
  assert.deepEqual(trackLengths([at(0), at(11)], [at(1)]), [2, 1]);
  assert.deepEqual(trackLengths([at(0), at(11)], [at(5.5)]), [1, 1, 1]);
  assert.deepEqual(trackLengths([at(0)], [at(-4), at(4)]), [1, 1, 1]);
});
it("protects tile detections and corroborated unassigned faces without giving them a card", () => {
  const tiled = { ...face(0.81), coverageOnly: true };
  const weak = {
    score: 0.53,
    box: { xmin: 200, ymin: 200, xmax: 222, ymax: 222 },
  };
  const falsePositive = { ...weak, score: 0.41 };
  const samples = [[tiled, weak], [weak], [], [falsePositive]];
  const times = [0, 0.04, 0.08, 0.12];
  const appearances = groupSamples(samples, 960, 540, times);
  assert.deepEqual(appearances, []);
  assert.deepEqual(
    protectUnassignedFaces(
      normalizeFaceSamples(samples, 960, 540),
      times,
      appearances,
    ).map((p) => p.first),
    [0, 0, 1],
  );
});
it("uses the same corroboration for every copy of a decoded frame", () => {
  const observation = face(0.53, 20);
  const samples = [[observation], [observation], [observation], [], []];
  const times = [0, 0, 1 / 12, 2 / 12, 2 / 12];
  assert.deepEqual(
    protectUnassignedFaces(
      normalizeFaceSamples(samples, 960, 540),
      times,
      [],
    ).map(({ first }) => first),
    [0, 1, 2],
  );
});
it("bridges a missing guard only between uniquely matched, distinct pictures", () => {
  const before = { first: 0, boxes: [[0, 0, 0.5, 0.5]] };
  const after = { first: 2, boxes: [[0.125, 0, 0.625, 0.5]] };
  const guards = [before, after];
  assert.deepEqual(interpolateFaceGuardGaps(guards, [0, 0.04, 0.08]), [
    { first: 1, boxes: [[0.0625, 0, 0.5625, 0.5]] },
  ]);
  assert.deepEqual(
    interpolateFaceGuardGaps([...guards, before], [0, 0.04, 0.08]),
    [],
  );
  assert.deepEqual(
    interpolateFaceGuardGaps([...guards, after], [0, 0.04, 0.08]),
    [],
  );
  assert.deepEqual(interpolateFaceGuardGaps(guards, [0, 0, 0.04]), []);
  assert.deepEqual(interpolateFaceGuardGaps(guards, [0, 0.04, 1]), []);
});
it("fills two missing head measurements only when both pictures are empty and the endpoints agree", () => {
  const before = { first: 0, boxes: [[0.1, 0.2, 0.2, 0.3]] };
  const after = { ...before, first: 3 };
  const times = [0, 0.04, 0.08, 0.12];
  assert.deepEqual(interpolateFaceGuardGaps([before, after], times, 2), [
    { first: 1, boxes: [before.boxes[0], before.boxes[0]] },
  ]);
  assert.deepEqual(
    interpolateFaceGuardGaps(
      [before, after, { ...before, first: 2 }],
      times,
      2,
    ),
    [],
  );
});
