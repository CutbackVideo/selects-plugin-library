"use strict";
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");

const { portraitIndex } = require("./unassigned-face-cards.cjs");

// YuNet scores and the small-face cutoff are in its 640px letterboxed input.
const SMALL_FACE_SCORE = 0.4;
const STRONG_FACE_SCORE = 0.8;
const SMALL_FACE_MAX_EDGE = 32;
function normalizeFaceSamples(samples, width, height) {
  const scale = Math.min(1, 640 / Math.max(width, height));
  return samples.map((faces) =>
    faces.map(({ box: { xmin, ymin, xmax, ymax }, score, coverageOnly, priorBox, priorTime, interpolated, landmarks }) => {
      const small =
        Math.max(xmax - xmin, ymax - ymin) * scale <= SMALL_FACE_MAX_EDGE;
      return {
        box: [xmin / width, ymin / height, xmax / width, ymax / height],
        score,
        primary: !coverageOnly,
        // For an otherwise unassigned track, require resolved features on
        // the face itself before using it as a selectable portrait.
        portraitMeasurement: !coverageOnly && !interpolated && score >= 0.65 &&
          landmarks?.length === 5 && landmarks[1].x - landmarks[0].x >=
            Math.max(6, (xmax - xmin) / 6) &&
          landmarks[2].x > xmin && landmarks[2].x < xmax,
        ...(interpolated && { interpolated: true }),
        ...(priorBox && { priorBox, priorTime }),
        cardCandidate:
          !coverageOnly &&
          (score >= STRONG_FACE_SCORE || (small && score >= SMALL_FACE_SCORE)),
      };
    }),
  );
}
const MAX_GAP_FRAMES = 3;
const MAX_ANCHOR_SECONDS = 0.16;
function preferredMatch(matches) {
  const [best, runnerUp] = matches.sort((a, b) => b.overlap - a.overlap);
  if (!runnerUp) return best;
  // When faces are close, use a match only if its advantage is clear.
  if (best.overlap >= 0.65 && best.overlap - runnerUp.overlap >= 0.25)
    return best;
  // If optical flow separates nearby detections only weakly, the actual
  // detector rectangles must independently favor the same established track.
  if (
    best.corroborated &&
    best.directOverlap >= 0.75 &&
    best.overlap >= 0.5 &&
    best.overlap - runnerUp.overlap >= 0.15 &&
    matches.slice(1).every(
      (other) => best.directOverlap - other.directOverlap >= 0.25,
    )
  )
    return best;
}
function matchAdjacentFaces(previous, observations, previousTime) {
  const matchesByTrack = new Map();
  const matchesByObservation = observations.map(({ box, priorBox, priorTime }) => {
    const matches = [];
    for (const track of previous) {
      const lastBox = track.observations[track.observations.length - 1].box;
      const aligned = priorBox && priorTime === previousTime;
      const overlapScore = faceBoxOverlap(lastBox, aligned ? priorBox : box);
      if (!Number.isFinite(overlapScore) || overlapScore < 0.3) continue;
      const match = {
        track,
        overlap: overlapScore,
        directOverlap: aligned ? faceBoxOverlap(lastBox, box) : overlapScore,
        corroborated: aligned && previousTime > track.startTime,
      };
      matches.push(match);
      const alternatives = matchesByTrack.get(track);
      if (alternatives) alternatives.push(match);
      else matchesByTrack.set(track, [match]);
    }
    return matches;
  });
  const preferredByTrack = new Map(
    [...matchesByTrack].map(([track, matches]) => [
      track,
      preferredMatch(matches),
    ]),
  );
  return matchesByObservation.map((matches) => {
    const match = preferredMatch(matches);
    return match && preferredByTrack.get(match.track) === match
      ? match.track
      : undefined;
  });
}
function lastFrame(track) {
  return track.first + track.boxes.length - 1;
}
function shortFaceGapCoverage(tracks, sourceTimes, confirmsIdentity) {
  const verified = [];
  const coverageOnly = [];
  if (tracks.length < 2) return { verified, coverageOnly };
  const activeByFrame = sourceTimes.map(() => []);
  const endingByFrame = sourceTimes.map(() => []);
  for (const track of tracks) {
    for (let frame = track.first; frame <= lastFrame(track); frame++) {
      activeByFrame[frame].push(track);
    }
    if (sourceTimes[lastFrame(track)] > sourceTimes[track.first]) {
      endingByFrame[lastFrame(track)].push(track);
    }
  }
  const incoming = new Map();
  const outgoing = new Map();
  for (const after of tracks) {
    if (sourceTimes[lastFrame(after)] <= sourceTimes[after.first]) continue;
    const end = after.first;
    for (
      let start = Math.max(0, end - MAX_GAP_FRAMES - 1);
      start < end - 1;
      start++
    ) {
      const elapsed = sourceTimes[end] - sourceTimes[start];
      if (elapsed <= 0 || elapsed > MAX_ANCHOR_SECONDS + 1e-6) continue;
      for (const before of endingByFrame[start]) {
        const left = before.boxes[before.boxes.length - 1];
        const right = after.boxes[0];
        if (faceBoxOverlap(left, right) < 0.4) continue;
        const boxes = [];
        for (let frame = start + 1; frame < end; frame++) {
          const fraction = (sourceTimes[frame] - sourceTimes[start]) / elapsed;
          const box = left.map(
            (value, i) => value + (right[i] - value) * fraction,
          );
          // Another person crossing the gap makes this an unsafe join. Keep
          // both original cards so turning one off cannot expose the other.
          if (
            activeByFrame[frame].some(
              (track) =>
                faceBoxOverlap(box, track.boxes[frame - track.first]) >= 0.2,
            )
          ) {
            break;
          }
          boxes.push(box);
        }
        if (boxes.length !== end - start - 1) continue;
        const gap = { before, after, boxes };
        const candidates = incoming.get(after);
        if (candidates) candidates.push(gap);
        else incoming.set(after, [gap]);
        outgoing.set(before, (outgoing.get(before) ?? 0) + 1);
      }
    }
  }
  for (const [after, [gap, competingGap]] of incoming) {
    if (competingGap || outgoing.get(gap.before) !== 1) continue;
    const span = { first: lastFrame(gap.before) + 1, boxes: gap.boxes };
    if (
      gap.before.person === after.person &&
      confirmsIdentity(gap.before, after)
    )
      verified.push({ ...span, person: after.person });
    else coverageOnly.push(span);
  }
  return { verified, coverageOnly };
}
// Form contiguous observations before using portrait evidence across gaps.
function groupFaceAppearances(samples, sourceTimes, unassigned) {
  const tracks = [];
  let previous = [];
  for (const [frame, faces] of samples.entries()) {
    const observations = faces.filter((face) => face.primary ?? face.cardCandidate);
    const matches = matchAdjacentFaces(previous, observations, sourceTimes[frame - 1]);
    previous = observations.map((observation, i) => {
      const prior = matches[i];
      if (prior) {
        prior.observations.push(observation);
        return prior;
      }
      const track = { first: frame, startTime: sourceTimes[frame], observations: [observation] };
      tracks.push(track);
      return track;
    });
  }
  const appearances = [];
  for (const { first, observations } of tracks) {
    // Three distinct decoded frames corroborate a weak track. Slow-motion
    // repeats of one source frame do not provide independent evidence.
    const lastTime = sourceTimes[first + observations.length - 1];
    const confirmed =
      observations.some((o) => o.score >= 0.65) &&
      observations.some(
        (_, i) =>
          sourceTimes[first + i] > sourceTimes[first] &&
          sourceTimes[first + i] < lastTime,
      );
    // Follow a measured face through changes in size and detector confidence.
    // Lower-confidence large faces can extend an established track, but
    // cannot establish an identity without a card-quality observation.
    const eligible = observations.some(o => o.cardCandidate);
    if (!eligible || (!confirmed && !observations.some(o => o.score >= STRONG_FACE_SCORE))) {
      if (unassigned && portraitIndex(observations, sourceTimes, first) >= 0)
        unassigned.push({first, observations});
      continue;
    }
    let run;
    for (const [i, observation] of observations.entries()) {
      if (!confirmed && observation.score < STRONG_FACE_SCORE) {
        run = undefined;
        continue;
      }
      if (!run) {
        run = { first: first + i, person: 0, boxes: [] };
        appearances.push(run);
      }
      run.boxes.push(observation.box);
    }
  }
  // Trimming weak observations can move the start past that of another track.
  return appearances
    .sort((a, b) => a.first - b.first)
    .map((track, person) => ({ ...track, person }));
}

module.exports = {
  faceBoxOverlap,
  SMALL_FACE_SCORE,
  STRONG_FACE_SCORE,
  normalizeFaceSamples,
  shortFaceGapCoverage,
  groupFaceAppearances,
};
