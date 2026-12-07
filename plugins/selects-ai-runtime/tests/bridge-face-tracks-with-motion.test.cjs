const { it } = require("node:test");
const assert = require("node:assert/strict");
const {
  assignAdjacentFaceGuards,
} = require("../lib/assign-adjacent-face-guards.cjs");
const {
  bridgeFaceTracksWithMotion,
} = require("../lib/bridge-face-tracks-with-motion.cjs");
const {
  bridgeUnassignedFaceGaps,
} = require("../lib/bridge-unassigned-face-gaps.cjs");
const { continueFaceCoverage } = require("../lib/continue-face-coverage.cjs");
const {
  recoverClipFaceCoverage,
} = require("../lib/recover-clip-face-coverage.cjs");
const { recoverUpperBodyGaps } = require("../lib/recover-upper-body-gaps.cjs");
const {
  recoverFaceTrackStarts,
} = require("../lib/recover-face-track-starts.cjs");
const source = {
  path: "/fixture.mp4",
  displayWidth: 960,
  displayHeight: 540,
  fps: 25,
  startSeconds: 2,
};
const box = [0.2, 0.3, 0.25, 0.4];
const appearance = (person, first) => ({
  first,
  person,
  boxes: Array.from({ length: 4 }, () => box),
});
const confirmedTrack = ({ frameCount }) => ({
  offsets: Array(frameCount * 4).fill(0),
  uncertain: [],
  review: [],
  lost: [],
});
it("uses the original portrait evidence when bridging padded mask positions", async () => {
  const before = appearance(0, 0);
  const after = appearance(1, 12);
  const appearances = [before, after];
  const sourceTimes = Array.from(
    { length: 16 },
    (_, frame) => frame / source.fps,
  );
  const observations = sourceTimes.map((_, frame) =>
    frame < 4 || frame >= 12 ? [{ box, score: 1 }] : [],
  );
  const original = structuredClone(appearances);
  const result = await recoverClipFaceCoverage(
    {
      appearances,
      observations,
      sourceTimes,
      source,
      confirmsIdentity: (left, right) => left === before && right === after,
    },
    async (request) => confirmedTrack(request),
    new AbortController().signal,
  );
  assert.deepEqual(appearances, original);
  assert.equal(result.appearances.length, 1);
  assert.equal(result.appearances[0].boxes.length, 16);
  assert.ok(result.appearances[0].boxes[0][0] < box[0]);
});
it("bridges both agreeing directions and gives every connected appearance one card", async () => {
  const requests = [];
  const tracks = await bridgeFaceTracksWithMotion(
    [appearance(0, 0), appearance(1, 12), appearance(2, 23)],
    source,
    async (request) => {
      requests.push(request);
      return confirmedTrack(request);
    },
    new AbortController().signal,
    () => true,
  );
  assert.equal(tracks.appearances.length, 1);
  assert.deepEqual(
    tracks.appearances[0].boxes,
    Array.from({ length: 27 }, () => box),
  );
  assert.equal(
    requests.some(
      (request) => request.reverse && request.startSeconds === 2.12,
    ),
    true,
  );
});
it("keeps separate cards when reverse tracking disagrees or another face crosses", async () => {
  const anchors = [appearance(0, 0), appearance(1, 12)];
  const signal = new AbortController().signal;
  const disagree = await bridgeFaceTracksWithMotion(
    anchors,
    source,
    async (request) => {
      const output = confirmedTrack(request);
      if (request.reverse) output.offsets[4] = 0.2;
      return output;
    },
    signal,
    () => true,
  );
  assert.equal(disagree.appearances, anchors);
  const crossing = [
    anchors[0],
    { person: 2, first: 8, boxes: [box] },
    anchors[1],
  ];
  const crowded = await bridgeFaceTracksWithMotion(
    crossing,
    source,
    async (request) => confirmedTrack(request),
    signal,
    () => true,
  );
  assert.equal(crowded.appearances, crossing);
});
it("keeps separate cards when two plausible motion matches share an anchor", async () => {
  const tracks = [appearance(0, 0), appearance(1, 12), appearance(2, 12)];
  const result = await bridgeFaceTracksWithMotion(
    tracks,
    source,
    async (request) => confirmedTrack(request),
    new AbortController().signal,
    () => true,
  );
  assert.equal(result.appearances, tracks);
});
it("checks isolated pairs when a crowded region exceeds the motion budget", async () => {
  const crowded = Array.from({ length: 18 }, (_, index) =>
    appearance(index, index < 9 ? 0 : 12),
  );
  const isolated = [0.75, 0.3, 0.8, 0.4];
  const before = {
    ...appearance(18, 0),
    boxes: Array(4).fill(isolated),
  };
  const after = {
    ...appearance(19, 12),
    boxes: Array(4).fill(isolated),
  };
  const requests = [];
  const result = await bridgeFaceTracksWithMotion(
    [...crowded, before, after],
    source,
    async (request) => {
      requests.push(request);
      return confirmedTrack(request);
    },
    new AbortController().signal,
    () => true,
  );
  assert.deepEqual(
    requests.map(({ region }) => region.x),
    [0.75, 0.75],
  );
  assert.deepEqual(result.appearances.slice(0, crowded.length), crowded);
  assert.deepEqual(result.appearances.at(-1)?.boxes, Array(16).fill(isolated));
});
it("keeps agreeing motion as coverage without giving either card the other person's observations", async () => {
  const tracks = [appearance(0, 0), appearance(1, 12)];
  const result = await bridgeFaceTracksWithMotion(
    tracks,
    source,
    async (request) => confirmedTrack(request),
    new AbortController().signal,
    () => false,
  );
  assert.equal(result.appearances, tracks);
  assert.deepEqual(result.coverageOnly, [
    { first: 4, boxes: Array(8).fill(box) },
  ]);
});
it("protects the prefix supported by separate starting observations and an earlier detection", async () => {
  const earlier = { ...appearance(0, 8), boxes: Array(6).fill(box) };
  const later = { ...appearance(1, 30), boxes: Array(10).fill(box) };
  const times = Array.from({ length: 40 }, (_, i) => i / source.fps);
  const calls = [];
  const result = await recoverFaceTrackStarts(
    [earlier, later],
    source,
    async (request) => {
      calls.push(request);
      return { ...confirmedTrack(request), review: [6, 7, 8] };
    },
    new AbortController().signal,
    times,
  );
  assert.deepEqual(
    calls.map(({ reverse, frameCount }) => [reverse, frameCount]),
    [
      [true, 31],
      [true, 39],
    ],
  );
  assert.deepEqual(result, [
    earlier,
    {
      ...later,
      recoveredPrefix: { first: 0, boxes: Array(30).fill(box) },
    },
  ]);
});
it("stops before unobserved frames and rejects a recovery with no earlier agreeing detection", async () => {
  const earlier = { ...appearance(0, 8), boxes: Array(6).fill(box) };
  const later = { ...appearance(1, 30), boxes: Array(10).fill(box) };
  const tracks = [earlier, later];
  const result = await recoverFaceTrackStarts(
    tracks,
    source,
    async (request) => ({ ...confirmedTrack(request), lost: [14] }),
    new AbortController().signal,
    Array.from({ length: 40 }, (_, i) => i / source.fps),
  );
  assert.equal(result, tracks);
});
it("skips reverse tracking when even the full recovery window cannot corroborate an earlier sighting", async () => {
  const tracks = [
    { ...appearance(0, 0), boxes: Array(500).fill(box) },
    { ...appearance(1, 500), boxes: Array(10).fill(box) },
  ];
  let calls = 0;
  const result = await recoverFaceTrackStarts(
    tracks,
    source,
    async (request) => {
      calls++;
      return confirmedTrack(request);
    },
    new AbortController().signal,
    Array.from({ length: 510 }, (_, i) => i / source.fps),
  );
  assert.equal(calls, 0);
  assert.equal(result, tracks);
});
it("follows a moving face through a detector gap but stops before an unobserved tracker frame", async () => {
  const step = 0.004;
  const boxes = [0, 1, 2, 3].map((n) =>
    box.map((edge, i) => edge + (i % 2 === 0 ? step * n : 0)),
  );
  const track = { first: 0, person: 4, boxes };
  const times = Array.from({ length: 12 }, (_, i) => i / source.fps);
  const result = await continueFaceCoverage(
    [track],
    [],
    times,
    source,
    async (request) => {
      const motion = confirmedTrack(request);
      for (let i = 1; i < request.frameCount; i++)
        motion.offsets[i * 4] = i * step;
      return { ...motion, uncertain: [5] };
    },
    new AbortController().signal,
  );
  assert.equal(result.length, 1);
  assert.partialDeepStrictEqual(result[0], { person: 4, first: 4 });
  assert.equal(result[0].boxes.length, 2);
  assert.ok(Math.abs(result[0].boxes[0][0] - (box[0] + 4 * step)) < 0.005);
  assert.ok(Math.abs(result[0].boxes[1][0] - (box[0] + 5 * step)) < 0.005);
});
it("drops a continuation parked on the occluder during a verified moving return", async () => {
  const { expectedReturnBoxes } = require("../lib/continue-face-coverage.cjs");
  const left = appearance(4, 0), right = appearance(4, 17);
  right.boxes = right.boxes.map(b => b.map((v, i) => i % 2 === 0 ? v + .4 : v));
  const times = Array.from({length: 21}, (_, i) => i / source.fps);
  const expected = expectedReturnBoxes([left,right], new Map([[left,right]]), times, b => b);
  const recover = hints => continueFaceCoverage([left,right], [], times, source,
    async request => confirmedTrack(request), new AbortController().signal, hints);
  const frames = spans => spans.flatMap(s => s.boxes.map((_,i) => s.first+i));
  const unbounded = frames(await recover()), bounded = frames(await recover(expected));
  assert.ok(unbounded.length > bounded.length);
  assert.ok(bounded.includes(4));
  assert.ok(!bounded.includes(10));
});
it("continues through an agreeing privacy-only observation without duplicating it", async () => {
  const frames = 9;
  const result = await continueFaceCoverage(
    [appearance(4, 0)],
    [{ first: 5, boxes: [box] }],
    Array.from({ length: frames }, (_, i) => i / source.fps),
    source,
    async (request) => confirmedTrack(request),
    new AbortController().signal,
  );
  assert.deepEqual(result, [
    { person: 4, first: 4, boxes: [box] },
    { person: 4, first: 6, boxes: [box, box, box] },
  ]);
});
it("does not extend a detector box clipped by the frame edge into the background", async () => {
  const touching = [0, 0.3, 0.05, 0.4];
  const track = {
    person: 4,
    first: 0,
    boxes: Array(4).fill(touching),
  };
  let tracked = false;
  const result = await continueFaceCoverage(
    [track],
    [],
    Array.from({ length: 9 }, (_, i) => i / source.fps),
    source,
    async (request) => {
      tracked = true;
      return confirmedTrack(request);
    },
    new AbortController().signal,
  );
  assert.equal(tracked, false);
  assert.deepEqual(result, []);
});
it("returns a one-frame observed guard to the same face card only after motion agrees both ways", async () => {
  const anchor = appearance(0, 0);
  const guard = { first: 4, boxes: [box] };
  const times = Array.from({ length: 5 }, (_, i) => i / source.fps);
  const signal = new AbortController().signal;
  const directions = [];
  const assigned = await assignAdjacentFaceGuards(
    [anchor],
    [guard],
    [guard],
    times,
    source,
    async (request) => {
      directions.push(request.reverse);
      return confirmedTrack(request);
    },
    signal,
  );
  assert.deepEqual(directions, [false, true]);
  assert.deepEqual(assigned, {
    appearances: [anchor, { ...guard, person: 0 }],
    guards: [],
  });
  const unconfirmed = await assignAdjacentFaceGuards(
    [anchor],
    [guard],
    [guard],
    times,
    source,
    async (request) => ({
      ...confirmedTrack(request),
      review: request.reverse ? [1] : [],
    }),
    signal,
  );
  assert.deepEqual(unconfirmed, { appearances: [anchor], guards: [guard] });
});
it("keeps masking across a detector gap bounded by profile detections that have no card", async () => {
  const guards = [
    { first: 0, boxes: [[...box], [...box]], score: 0.62 },
    { first: 6, boxes: [[...box], [...box]], score: 0.49 },
  ];
  const times = Array.from({ length: 8 }, (_, i) => i / source.fps);
  const follow = async (request) => confirmedTrack(request);
  const signal = new AbortController().signal;
  const result = await bridgeUnassignedFaceGaps(
    [],
    guards,
    guards,
    [],
    times,
    source,
    follow,
    signal,
  );
  assert.deepEqual(result, [{ first: 2, boxes: Array(4).fill(box) }]);
  const crossing = [{ first: 4, boxes: [box] }];
  const blocked = await bridgeUnassignedFaceGaps(
    crossing,
    guards,
    guards,
    [],
    times,
    source,
    follow,
    signal,
  );
  assert.deepEqual(blocked, []);
  const weak = guards.map((guard) => ({ ...guard, score: 0.45 }));
  const unsupported = await bridgeUnassignedFaceGaps(
    [],
    weak,
    weak,
    [],
    times,
    source,
    follow,
    signal,
  );
  assert.deepEqual(unsupported, []);
});
it("bridges a moving profile through scale review when both tracks and weak detections agree", async () => {
  const step = 0.002;
  const at = (frame) => [
    box[0] + frame * step,
    box[1],
    box[2] + frame * step,
    box[3],
  ];
  const guards = [
    { first: 0, boxes: [at(0), at(1)], score: 0.62 },
    { first: 20, boxes: [at(20), at(21)], score: 0.57 },
  ];
  const times = Array.from({ length: 22 }, (_, i) => i / source.fps);
  const signal = new AbortController().signal;
  const follow = async (request) => {
    const motion = confirmedTrack(request);
    for (let i = 1; i < request.frameCount; i++)
      motion.offsets[i * 4] = i * step * (request.reverse ? -1 : 1);
    return { ...motion, review: [12, 19] };
  };
  const result = await bridgeUnassignedFaceGaps(
    [],
    guards,
    guards,
    [],
    times,
    source,
    follow,
    signal,
    (frame) => ([7, 14].includes(frame) ? [at(frame)] : []),
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].first, 2);
  assert.equal(result[0].boxes.length, 18);
  const noEvidence = await bridgeUnassignedFaceGaps(
    [],
    guards,
    guards,
    [],
    times,
    source,
    follow,
    signal,
  );
  assert.deepEqual(noEvidence, []);
});
it("fills only a bracketed subject gap with verified upper-body motion", async () => {
  const lastFrame = 8;
  const times = Array.from({ length: lastFrame + 1 }, (_, f) => f / source.fps);
  const analysis = {
    resourceId: "r",
    origin: 0,
    end: 1,
    fps: 25,
    frames: times.length,
    appearances: [
      { first: 0, person: 3, boxes: [box] },
      { first: lastFrame, person: 3, boxes: [box] },
    ],
    observedFaceBoxes: times.map((_, f) =>
      f === 0 || f === lastFrame ? [box] : [],
    ),
  };
  const samples = analysis.observedFaceBoxes.map((row) =>
    row.map((box) => ({ box, score: 0.9 })),
  );
  const signal = new AbortController().signal;
  const requests = [];
  const recover = (track, data = analysis, hits = samples) =>
    recoverUpperBodyGaps(data, times, hits, source, track, signal);
  const track = async (request) => {
    requests.push(request);
    return confirmedTrack(request);
  };
  const upperBodyGaps = await recover(track);
  assert.deepEqual(
    requests.map((r) => r.reverse),
    [false, true],
  );
  assert.ok(requests[0].region.height > box[3] - box[1]);
  assert.equal(upperBodyGaps.length, 1);
  assert.partialDeepStrictEqual(upperBodyGaps[0], { first: 1, person: 3 });
  assert.equal(upperBodyGaps[0].boxes.length, lastFrame - 1);
  const existing = {
    ...analysis,
    observedContinuations: [
      { first: 1, boxes: [box] },
      { first: 4, boxes: [box, box] },
    ],
  };
  const partial = await recover(track, existing);
  assert.deepEqual(
    partial.map((g) => [g.first, g.boxes.length, g.anchorFrames]),
    [
      [2, 2, [0, lastFrame]],
      [6, 2, [0, lastFrame]],
    ],
  );
  const attempts = requests.length;
  const weak = samples.map((row) =>
    row.map((hit) => ({ ...hit, score: 0.41 })),
  );
  assert.deepEqual(await recover(track, analysis, weak), []);
  assert.equal(requests.length, attempts);
  assert.deepEqual(
    await recover(async (req) => ({ ...confirmedTrack(req), absent: [1] })),
    [],
  );
  assert.deepEqual(
    await recover(async () => {
      throw Error("native tracker unavailable");
    }),
    [],
  );
});
it("finds a displaced face along the motion path and checks the return trip", async () => {
  const last = 20;
  const step = 0.005;
  const end = [box[0] + last * step, box[1], box[2] + last * step, box[3]];
  const times = Array.from({ length: last + 1 }, (_, f) => f / source.fps);
  const rows = times.map((_, f) => (f === 0 ? [box] : f === last ? [end] : []));
  const analysis = {
    resourceId: "r",
    origin: 0,
    end: 1,
    fps: source.fps,
    frames: times.length,
    appearances: [],
    observedFaceBoxes: rows,
  };
  const recover = (returnStep) =>
    recoverUpperBodyGaps(
      analysis,
      times,
      rows.map((row) => row.map((box) => ({ box, score: 0.9 }))),
      source,
      async (req) => ({
        ...confirmedTrack(req),
        offsets: Array.from({ length: req.frameCount }, (_, i) => [
          i * (req.reverse ? returnStep : step),
          0,
          0,
          0,
        ]).flat(),
      }),
      new AbortController().signal,
    );
  const [gap] = await recover(-step);
  assert.equal(gap.boxes.length, last - 1);
  assert.ok(Math.abs(gap.boxes[9][0] - (box[0] + 10 * step)) < 0.005);
  assert.deepEqual(await recover(0), []);
});
it("masks an unbracketed turn only while both trackers support the face", async () => {
  const times = Array.from({ length: 12 }, (_, f) => f / source.fps);
  const rows = times.map((_, f) => (f < 2 ? [box] : []));
  const analysis = {
    resourceId: "r",
    origin: 0,
    end: 1,
    fps: source.fps,
    frames: rows.length,
    appearances: [{ person: 3, first: 0, boxes: [box, box] }],
    observedFaceBoxes: rows,
  };
  const gaps = await recoverUpperBodyGaps(
    analysis,
    times,
    rows.map((row) => row.map((b) => ({ box: b, score: 0.9 }))),
    source,
    async (request) => {
      const head = request.region.height < (box[3] - box[1]) * 1.1;
      return { ...confirmedTrack(request), review: head ? [4] : [] };
    },
    new AbortController().signal,
  );
  assert.equal(gaps.length, 1);
  assert.partialDeepStrictEqual(gaps[0], {
    first: 2,
    anchorFrames: [0, 1],
    person: 3,
  });
  assert.equal(gaps[0].boxes.length, 3);
});
it("recovers backwards into a measured hole after the face returns at a new angle", async () => {
  const earlier = [0.166, 0.32, 0.216, 0.42];
  const rows = [[earlier], [], [], [], [box], [box]];
  const times = rows.map((_, f) => f / source.fps);
  const recover = (first) => {
    const measured = [first, ...rows.slice(1)];
    return recoverUpperBodyGaps(
      {
        resourceId: "r",
        origin: 0,
        end: 1,
        fps: source.fps,
        frames: rows.length,
        appearances: [],
        observedFaceBoxes: measured,
      },
      times,
      measured.map((row) => row.map((box) => ({ box, score: 0.65 }))),
      source,
      async (req) => confirmedTrack(req),
      new AbortController().signal,
    );
  };
  const [gap] = await recover([earlier]);
  assert.partialDeepStrictEqual(gap, {
    first: 1,
    anchorFrames: [4, 5],
    left: box,
    right: box,
  });
  assert.equal(gap.boxes.length, 3);
  assert.deepEqual(await recover([]), []);
});

it("keeps blur lanes in candidate order when parallel checks finish in opposite orders", async () => {
  const right = [0.7, 0.3, 0.75, 0.4];
  const tracks = [0, 10].flatMap(first => [box, right].map((face, person) => ({
    first, person, boxes: Array(5).fill(face),
  })));
  async function recover(delayLeft) {
    const result = await bridgeFaceTracksWithMotion(
      tracks, { ...source, parallelTracking: true },
      async request => {
        if ((request.region.x < 0.5) === delayLeft)
          await new Promise(resolve => setImmediate(resolve));
        return confirmedTrack(request);
      },
      new AbortController().signal, () => false,
    );
    return result.coverageOnly;
  }
  const expected = [box, right].map(face => ({ first: 5, boxes: Array(5).fill(face) }));
  assert.deepEqual(await recover(true), expected);
  assert.deepEqual(await recover(false), expected);
});
