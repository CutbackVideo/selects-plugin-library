// Generated from cutback-client by scripts/build-object-tracker-workflow.mjs.
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/builtin-apps/object-tracker/face-analysis/analyze-face-shots.cjs
var require_analyze_face_shots = __commonJS({
  "src/builtin-apps/object-tracker/face-analysis/analyze-face-shots.cjs"(exports2, module2) {
    "use strict";
    function shotFrames(rows, first, end) {
      return first === 0 && end === rows.length ? rows : rows.slice(first, end);
    }
    function toClipSpan(span, first) {
      if (!first) return span;
      return {
        ...span,
        first: first + span.first,
        ...span.anchorFrames && { anchorFrames: span.anchorFrames.map((frame) => first + frame) }
      };
    }
    async function analyzeFaceShots2(input, evidence, services) {
      const {
        unassignedFaceCards,
        appendUnassignedCards,
        groupFaceAppearances,
        groupFacePortraits,
        recoverClipFaceCoverage,
        recoverUpperBodyGaps,
        independentFaceCoverage,
        FACE_DETECTION_VERSION,
        matchFaceSubjects
      } = services.stages;
      const { detectionPages, samples, observations, supplemental, times, width, height, model, starts } = evidence;
      const { readPictures, embed, track, parallelTracking, signal } = services;
      const { fps, frameCount } = input.analysis;
      const shots = [], portraits = [];
      const shotEvidence = (first2, end) => detectionPages ? detectionPages.shot(first2, end, width, height) : { seen: shotFrames(observations, first2, end), coverage: shotFrames(supplemental, first2, end) };
      const boundaries = [...starts, frameCount];
      let first = 0;
      for (const end of boundaries) {
        const { seen } = await shotEvidence(first, end);
        const clock = shotFrames(times, first, end);
        const unassigned = [];
        const appearances = groupFaceAppearances(seen, clock, unassigned);
        for (const appearance of appearances) {
          appearance.first += first;
          portraits.push(appearance);
        }
        shots.push({ first, end, appearances, unassigned });
        first = end;
      }
      const sameShotLinks = /* @__PURE__ */ new Map();
      const confirmsIdentity = await groupFacePortraits(
        readPictures,
        portraits,
        samples,
        width,
        height,
        signal,
        times,
        embed,
        fps,
        starts,
        sameShotLinks
      );
      const result = {
        detectorVersion: FACE_DETECTION_VERSION,
        detectorModel: model,
        fps,
        frames: frameCount,
        ...starts.length && { shotStarts: starts },
        appearances: [],
        observedFaceBoxes: []
      };
      const cards = [];
      for (const { first: first2, end, appearances, unassigned } of shots) {
        signal.throwIfAborted();
        const { seen, coverage } = await shotEvidence(first2, end);
        const clock = shotFrames(times, first2, end);
        const boxes = seen.map((row) => row.map((face) => face.box));
        for (const row of boxes) result.observedFaceBoxes.push(row);
        for (const appearance of appearances) appearance.first -= first2;
        const source = {
          startSeconds: input.sourceRange.startSeconds + first2 / fps,
          fps,
          displayWidth: width,
          displayHeight: height,
          parallelTracking,
          clipFrameCount: frameCount
        };
        const recovered = await recoverClipFaceCoverage({
          appearances,
          observations: seen,
          sourceTimes: clock,
          source,
          confirmsIdentity,
          sameShotLinks
        }, track, signal);
        for (const card of unassignedFaceCards(unassigned, appearances, recovered, seen, clock, width, height)) {
          cards.push({ ...card, first: card.first + first2, portraitFrame: card.portraitFrame + first2 });
        }
        const independent = independentFaceCoverage(coverage, seen, clock);
        const shot = {
          ...recovered,
          fps,
          frames: end - first2,
          observedFaceBoxes: boxes,
          ...independent.length && { independentCoverage: independent }
        };
        const upper = await recoverUpperBodyGaps(shot, clock, seen, source, track, signal);
        for (const [key, spans] of Object.entries({ ...recovered, independentCoverage: independent, upperBodyGaps: upper })) {
          if (!spans.length) continue;
          const output = result[key] ??= [];
          for (const span of spans) output.push(toClipSpan(span, first2));
        }
      }
      await appendUnassignedCards(result.appearances, cards, readPictures, signal);
      matchFaceSubjects(result.appearances, input.analysis.references ?? []);
      return result;
    }
    module2.exports = { analyzeFaceShots: analyzeFaceShots2 };
  }
});

// src/builtin-apps/object-tracker/masks/faceAnalysisShots.ts
function localSpan(span, start, end) {
  const from = Math.max(span.first, start);
  const to = Math.min(span.first + span.boxes.length, end);
  return {
    ...span,
    first: from - start,
    boxes: from === span.first && to === span.first + span.boxes.length ? span.boxes : span.boxes.slice(from - span.first, to - span.first)
  };
}
function appearanceInShot(span, start, end) {
  const local = localSpan(span, start, end);
  const prefix = span.recoveredPrefix;
  if (prefix) {
    if (prefix.first < end && prefix.first + prefix.boxes.length > start)
      local.recoveredPrefix = localSpan(prefix, start, end);
    else delete local.recoveredPrefix;
  }
  return local;
}
function gapInShot(span, start, end) {
  const [left, right] = span.anchorFrames ?? [
    span.first - 1,
    span.first + span.boxes.length
  ];
  if (left < start || right >= end) return;
  const local = localSpan(span, start, end);
  if (span.anchorFrames) local.anchorFrames = [left - start, right - start];
  return local;
}
function spansByShot(spans, starts, frames, project = localSpan) {
  const buckets = /* @__PURE__ */ new Map();
  for (const span of spans ?? []) {
    let low = 0, high = starts.length;
    while (low + 1 < high) {
      const mid = low + high >>> 1;
      if (starts[mid] <= span.first) low = mid;
      else high = mid;
    }
    for (let i = low; i < starts.length && starts[i] < span.first + span.boxes.length; i++) {
      const item = project(span, starts[i], starts[i + 1] ?? frames);
      if (!item) continue;
      const bucket = buckets.get(i);
      if (bucket) bucket.push(item);
      else buckets.set(i, [item]);
    }
  }
  return buckets;
}
function* faceAnalysisShots(analysis) {
  if (!analysis.shotStarts?.length) {
    yield { first: 0, analysis };
    return;
  }
  const starts = [0, ...analysis.shotStarts];
  const bins = (spans) => spansByShot(spans, starts, analysis.frames);
  const appearances = spansByShot(
    analysis.appearances,
    starts,
    analysis.frames,
    appearanceInShot
  );
  const gaps = spansByShot(
    analysis.upperBodyGaps,
    starts,
    analysis.frames,
    gapInShot
  );
  const coverage = bins(analysis.coverageOnly), continuations = bins(analysis.continuations);
  const guards = bins(analysis.guardContinuations), observations = bins(analysis.observedContinuations);
  const cardGaps = analysis.cardGaps && bins(analysis.cardGaps);
  const independent = bins(analysis.independentCoverage);
  for (let i = 0; i < starts.length; i++) {
    const first = starts[i], end = starts[i + 1] ?? analysis.frames;
    yield {
      first,
      analysis: {
        ...analysis,
        frames: end - first,
        shotStarts: void 0,
        observedFaceBoxes: analysis.observedFaceBoxes?.slice(first, end),
        appearances: appearances.get(i) ?? [],
        coverageOnly: coverage.get(i),
        continuations: continuations.get(i),
        guardContinuations: guards.get(i),
        observedContinuations: observations.get(i),
        independentCoverage: independent.get(i),
        upperBodyGaps: gaps.get(i),
        cardGaps: cardGaps ? cardGaps.get(i) ?? [] : void 0
      }
    };
  }
}
var init_faceAnalysisShots = __esm({
  "src/builtin-apps/object-tracker/masks/faceAnalysisShots.ts"() {
    "use strict";
  }
});

// src/builtin-apps/object-tracker/masks/faceTrackEvidence.ts
function boxesByFrame(spans) {
  const rows = /* @__PURE__ */ new Map();
  for (const { first, boxes } of spans)
    boxes.forEach((box, i) => {
      const row = rows.get(first + i);
      if (row) row.push(box);
      else rows.set(first + i, [box]);
    });
  return rows;
}
function mapFaceSpan({ first, boxes }, atFrame) {
  const spans = [];
  let active;
  boxes.forEach((box, i) => {
    const next = atFrame(box, first + i);
    if (!next) {
      active = void 0;
      return;
    }
    if (!active) {
      active = { first: first + i, boxes: [] };
      spans.push(active);
    }
    active.boxes.push(next);
  });
  return spans;
}
function framesByPerson(tracks) {
  const index = /* @__PURE__ */ new Map();
  for (const { person, first, boxes } of tracks) {
    const frames = index.get(person) ?? /* @__PURE__ */ new Set();
    boxes.forEach((_, i) => frames.add(first + i));
    index.set(person, frames);
  }
  return index;
}
function identifiedFaceTracks(analysis, include = () => true) {
  const observed = analysis.appearances.filter(include);
  const frames = framesByPerson(observed);
  const tracks = [...observed];
  for (const track of analysis.continuations ?? []) {
    if (!include(track)) continue;
    const seen = frames.get(track.person);
    const spans = mapFaceSpan(
      track,
      (box, frame) => seen?.has(frame) ? void 0 : box
    );
    for (const span of spans) tracks.push({ ...span, person: track.person });
  }
  return tracks;
}
var init_faceTrackEvidence = __esm({
  "src/builtin-apps/object-tracker/masks/faceTrackEvidence.ts"() {
    "use strict";
  }
});

// src/domain/model/sequence/editing/clipFaceAnalysis.ts
function faceBoxOverlap(a, b) {
  const area = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return area / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - area);
}
var init_clipFaceAnalysis = __esm({
  "src/domain/model/sequence/editing/clipFaceAnalysis.ts"() {
    "use strict";
  }
});

// src/builtin-apps/object-tracker/masks/faceMeasurementMatch.ts
function sameHead(a, b) {
  if (faceBoxOverlap(a, b) >= HEAD_OVERLAP) return true;
  let alignment = 1;
  for (const axis of [0, 1]) {
    const aw = a[axis + 2] - a[axis], bw = b[axis + 2] - b[axis];
    const common = Math.min(a[axis + 2], b[axis + 2]) - Math.max(a[axis], b[axis]);
    if (common < 0.75 * Math.min(aw, bw)) return false;
    const delta = Math.abs(a[axis] + aw / 2 - b[axis] - bw / 2);
    alignment = Math.min(alignment, 1 - 2 * delta / Math.max(aw, bw));
  }
  return 0.75 * alignment >= HEAD_OVERLAP;
}
function matchPredictedFace(prediction, candidates) {
  let best;
  let score = 0;
  for (const box of candidates) {
    const overlap = faceBoxOverlap(box, prediction);
    if (overlap > score) {
      score = overlap;
      best = box;
    }
  }
  if (!best || score < HEAD_OVERLAP) return;
  for (const box of candidates) {
    if (box !== best && faceBoxOverlap(prediction, box) > score - AMBIGUITY_MARGIN && faceBoxOverlap(best, box) < 0.5)
      return;
  }
  return best;
}
var HEAD_OVERLAP, AMBIGUITY_MARGIN;
var init_faceMeasurementMatch = __esm({
  "src/builtin-apps/object-tracker/masks/faceMeasurementMatch.ts"() {
    "use strict";
    init_clipFaceAnalysis();
    HEAD_OVERLAP = 0.35;
    AMBIGUITY_MARGIN = 0.12;
  }
});

// src/builtin-apps/object-tracker/masks/measuredCardGaps.ts
function measuredCardGaps(shot, tracks, cardMembers = []) {
  if (!shot.coverageOnly?.length || !Number.isFinite(shot.fps) || shot.fps <= 0)
    return [];
  const cardOf = /* @__PURE__ */ new Map();
  for (const members of cardMembers)
    for (const id of members) cardOf.set(id, members[0]);
  const starts = /* @__PURE__ */ new Map();
  for (const span of tracks) {
    if (!span.boxes.length) continue;
    const row = starts.get(span.first);
    if (row) row.push(span);
    else starts.set(span.first, [span]);
  }
  const guards = boxesByFrame(shot.coverageOnly);
  const estimates = boxesByFrame(shot.observedContinuations ?? []);
  const occupied = /* @__PURE__ */ new Map();
  for (const { first, boxes } of tracks)
    boxes.forEach((box, i) => {
      const f = first + i;
      if (!guards.has(f) && !estimates.has(f)) return;
      const row = occupied.get(f);
      if (row) row.push(box);
      else occupied.set(f, [box]);
    });
  function* intervals() {
    for (const span of tracks) {
      const first = span.first + span.boxes.length;
      const left = span.boxes.at(-1);
      if (!left || !guards.get(first)?.some((b) => faceBoxOverlap(left, b) > 0))
        continue;
      const card = cardOf.get(span.person) ?? span.person;
      for (let end = first + 1; end < shot.frames && (end - first + 1) / shot.fps <= 0.25; end++) {
        if (!guards.has(end - 1)) continue;
        for (const next of starts.get(end) ?? []) {
          const sameCard = card === (cardOf.get(next.person) ?? next.person);
          if (!sameCard && end - first > 3) continue;
          yield {
            first,
            end,
            left,
            right: next.boxes[0],
            person: span.person,
            sameCard
          };
        }
      }
    }
  }
  const candidates = [];
  const claims = /* @__PURE__ */ new Map();
  for (const { first, end, left, right, person, sameCard } of intervals()) {
    const boxes = [];
    for (let f = first; f < end; f++) {
      const t = (f - first + 1) / (end - first + 1);
      const expected = left.map((v, i) => v + (right[i] - v) * t);
      const measured = guards.get(f) ?? [];
      const evidence = f > first && f < end - 1 && !measured.some((b) => sameHead(b, expected)) ? estimates.get(f) ?? [] : measured;
      const hit = matchPredictedFace(expected, evidence);
      if (!hit || faceBoxOverlap(boxes.at(-1) ?? left, hit) <= 0 || occupied.get(f)?.some((b) => sameHead(b, hit)))
        break;
      boxes.push(hit);
    }
    if (boxes.length !== end - first || faceBoxOverlap(boxes[boxes.length - 1], right) <= 0)
      continue;
    boxes.forEach((box, i) => {
      const row = claims.get(first + i);
      const claim = { box, sameCard };
      if (row) row.push(claim);
      else claims.set(first + i, [claim]);
    });
    candidates.push({ first, boxes, person, sameCard });
  }
  return candidates.filter(
    ({ first, boxes, sameCard }) => boxes.every(
      (box, i) => claims.get(first + i).filter((c) => (!sameCard || c.sameCard) && sameHead(c.box, box)).length === 1
    )
  );
}
var init_measuredCardGaps = __esm({
  "src/builtin-apps/object-tracker/masks/measuredCardGaps.ts"() {
    "use strict";
    init_clipFaceAnalysis();
    init_faceTrackEvidence();
    init_faceMeasurementMatch();
  }
});

// src/builtin-apps/object-tracker/masks/selectedFaceCardGaps.ts
function selectedFaceCardGaps(shot) {
  if (2 / shot.fps > 0.16 || !shot.independentCoverage?.length || !shot.observedContinuations?.length)
    return [];
  const cards = shot.appearances.filter((a) => a.independentCard);
  const starts = new Set(cards.map((a) => a.first));
  const leftEdges = cards.filter(
    (a) => starts.has(a.first + a.boxes.length + 1)
  );
  if (!leftEdges.length) return [];
  const sightings = boxesByFrame(shot.independentCoverage);
  const corroborated = new Set(
    cards.filter(
      (card) => card.boxes.some(
        (box, i) => sightings.get(card.first + i)?.some((other) => sameHead(box, other))
      )
    )
  );
  const rows = /* @__PURE__ */ new Map();
  const estimates = /* @__PURE__ */ new Map();
  for (const left of leftEdges) {
    const f = left.first + left.boxes.length;
    estimates.set(f, []);
    for (const at of [f - 1, f, f + 1]) rows.set(at, []);
  }
  for (const span of shot.observedContinuations)
    span.boxes.forEach((box, i) => estimates.get(span.first + i)?.push(box));
  for (const span of [...shot.appearances, ...shot.continuations ?? []])
    span.boxes.forEach(
      (box, i) => rows.get(span.first + i)?.push({
        box,
        start: i === 0 && "independentCard" in span && span.independentCard === true ? span : void 0
      })
    );
  const gaps = [];
  for (const left of leftEdges) {
    const f = left.first + left.boxes.length;
    const a = left.boxes[left.boxes.length - 1];
    const right = rows.get(f + 1).filter((r) => faceBoxOverlap(a, r.box) >= 0.3);
    if (right.length !== 1) continue;
    const [next] = right;
    if (!next.start || next.start.person === left.person || !corroborated.has(left) && !corroborated.has(next.start))
      continue;
    if (rows.get(f - 1).filter((r) => faceBoxOverlap(next.box, r.box) >= 0.3).length !== 1)
      continue;
    const box = a.map((v, i) => (v + next.box[i]) / 2);
    if (rows.get(f).some((r) => sameHead(r.box, box)) || shot.observedFaceBoxes?.[f]?.some((b) => sameHead(b, box)))
      continue;
    const nearby = estimates.get(f).filter((b) => sameHead(b, box));
    if (nearby.length && nearby.every((b) => sameHead(b, a) && sameHead(b, next.box)))
      gaps.push({ first: f, boxes: [box], person: left.person });
  }
  return gaps;
}
var init_selectedFaceCardGaps = __esm({
  "src/builtin-apps/object-tracker/masks/selectedFaceCardGaps.ts"() {
    "use strict";
    init_clipFaceAnalysis();
    init_faceTrackEvidence();
    init_faceMeasurementMatch();
  }
});

// src/builtin-apps/object-tracker/face-analysis/scanCardGaps.ts
var scanCardGaps_exports = {};
__export(scanCardGaps_exports, {
  cardGapsForShot: () => cardGapsForShot,
  scanCardGaps: () => scanCardGaps
});
function scanCardGaps(analysis, signal) {
  const gaps = [];
  for (const { first, analysis: shot } of faceAnalysisShots(analysis)) {
    signal.throwIfAborted();
    const identified = identifiedFaceTracks(shot);
    for (const span of cardGapsForShot(shot, identified)) {
      gaps.push({
        person: span.person,
        first: first + span.first,
        boxes: span.boxes
      });
    }
  }
  return gaps;
}
function cardGapsForShot(shot, identified, cardMembers) {
  return [
    ...measuredCardGaps(shot, identified, cardMembers),
    ...selectedFaceCardGaps(shot)
  ];
}
var init_scanCardGaps = __esm({
  "src/builtin-apps/object-tracker/face-analysis/scanCardGaps.ts"() {
    "use strict";
    init_faceAnalysisShots();
    init_faceTrackEvidence();
    init_measuredCardGaps();
    init_selectedFaceCardGaps();
  }
});

// src/builtin-apps/object-tracker/face-analysis/analyze-faces.cjs
var { analyzeFaceShots } = require_analyze_face_shots();
var { scanCardGaps: scanCardGaps2 } = (init_scanCardGaps(), __toCommonJS(scanCardGaps_exports));
function* detectionWindows(input) {
  const { fps, frameCount } = input.analysis;
  const start = input.sourceRange.startSeconds;
  const window = Math.max(1, Math.floor(fps * 5));
  for (let first = 0; first < frameCount; first += window) {
    const count = Math.min(window, frameCount - first);
    const range = {
      startSeconds: Math.max(0, start + (first - 1) / fps),
      endSeconds: Math.min(
        input.sourceRange.endSeconds,
        start + (first + count) / fps
      )
    };
    yield { first, count, range };
  }
}
async function analyzeFaces(input, {
  stages,
  detect,
  detectionPages,
  prepareWindows = (windows) => windows,
  pictureAt,
  embed,
  readPictures = async function* (frames) {
    for (const frame of frames) {
      signal.throwIfAborted();
      yield [frame, await pictureAt(frame)];
    }
  },
  track,
  parallelTracking = false,
  shotStarts = [],
  progress,
  signal
}) {
  const { fps, frameCount } = input.analysis;
  if (!Number.isFinite(fps) || fps <= 0 || fps > 1e3 || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 1e6)
    throw Error("Invalid face analysis range");
  const start = input.sourceRange.startSeconds;
  const observations = [], samples = [], supplemental = [], times = [];
  let previousWindowEnd;
  let width = 0, height = 0, model;
  for await (const { first, count, range, coverage } of prepareWindows(
    detectionWindows(input)
  )) {
    signal.throwIfAborted();
    const data = await detect(previousWindowEnd && previousWindowEnd.sourceTimeSeconds < range.startSeconds ? { ...range, startSeconds: Math.max(0, previousWindowEnd.sourceTimeSeconds - 1e-6) } : range, coverage);
    if (!data.samples.length || width && (data.frameSize.width !== width || data.frameSize.height !== height))
      throw Error("Inconsistent face detection window");
    ({ width, height } = data.frameSize);
    model = data.model;
    const rows = [], coverageRows = [];
    let cursor = 0;
    for (let f = 0; f < count; f++) {
      const time = start + (first + f) / fps;
      while (cursor + 1 < data.samples.length && data.samples[cursor + 1].sourceTimeSeconds <= time + 1e-6)
        cursor++;
      const decoded = data.samples[cursor];
      const sample = decoded.sourceTimeSeconds === previousWindowEnd?.sourceTimeSeconds ? previousWindowEnd : decoded;
      if (Math.abs(sample.sourceTimeSeconds - time) > 1.5 / fps) {
        const next = data.samples[cursor + 1];
        const held = Number.isSafeInteger(decoded.index) && next?.index === decoded.index + 1 && sample.sourceTimeSeconds <= time && time < next.sourceTimeSeconds;
        const heldAtEnd = !next && sample.sourceTimeSeconds === data.lastPicture?.time && sample.sourceTimeSeconds <= time && time < data.lastPicture.end;
        if (!held && !heldAtEnd) throw Error("Missing source frame in face analysis");
      }
      rows.push(sample.faces);
      coverageRows.push(sample.coverage ?? []);
      times.push(sample.sourceTimeSeconds);
    }
    previousWindowEnd = data.samples[data.samples.length - 1];
    if (detectionPages) await detectionPages.write(first, rows, coverageRows);
    else {
      for (const row of stages.normalizeFaceSamples(rows, width, height)) observations.push(row);
      for (const row of rows) samples.push(row);
      for (const row of coverageRows) supplemental.push(row);
    }
    await progress(first + count);
  }
  const result = await analyzeFaceShots(input, {
    detectionPages,
    samples: detectionPages ?? samples,
    observations,
    supplemental,
    times,
    width,
    height,
    model,
    starts: shotStarts
  }, { stages, readPictures, embed, track, parallelTracking, signal });
  if (input.analysis.prepareCardGaps) {
    result.cardGapFps = fps;
    result.cardGaps = scanCardGaps2(result, signal);
  }
  return result;
}
module.exports = { analyzeFaces };
