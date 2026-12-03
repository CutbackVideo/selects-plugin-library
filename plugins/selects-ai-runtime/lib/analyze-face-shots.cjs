"use strict";
const { groupFaceAppearances } = require("./face-appearances.cjs");
const { groupFacePortraits } = require("./group-face-portraits.cjs");
const { recoverClipFaceCoverage } = require("./recover-clip-face-coverage.cjs");
const { recoverUpperBodyGaps } = require("./recover-upper-body-gaps.cjs");
const { independentFaceCoverage } = require("./independent-face-coverage.cjs");
const { FACE_DETECTION_VERSION } = require("./clip-face-analysis.cjs");
const { matchFaceSubjects } = require("./match-face-subjects.cjs");

function shotFrames(rows, first, end) {
  return first === 0 && end === rows.length ? rows : rows.slice(first, end);
}

function toClipSpan(span, first) {
  if (!first) return span;
  return {
    ...span,
    first: first + span.first,
    ...(span.anchorFrames && { anchorFrames: span.anchorFrames.map(frame => first + frame) }),
  };
}

async function analyzeFaceShots(input, evidence, services) {
  const { samples, observations, supplemental, times, width, height, model, starts } = evidence;
  const { readPictures, embed, track, parallelTracking, signal } = services;
  const { fps, frameCount } = input.analysis;
  const shots = [], portraits = [];
  const boundaries = [...starts, frameCount];
  let first = 0;
  for (const end of boundaries) {
    const seen = shotFrames(observations, first, end);
    const clock = shotFrames(times, first, end);
    const appearances = groupFaceAppearances(seen, clock);
    // Portrait sampling and person IDs belong to the entire clip.
    for (const appearance of appearances) {
      appearance.first += first;
      portraits.push(appearance);
    }
    shots.push({ first, end, seen, clock, appearances });
    first = end;
  }
  const confirmsIdentity = await groupFacePortraits(readPictures, portraits,
    samples, width, height, signal, times, embed, fps, starts);
  const result = {
    detectorVersion: FACE_DETECTION_VERSION, detectorModel: model, fps, frames: frameCount,
    ...(starts.length && { shotStarts: starts }),
    appearances: [], observedFaceBoxes: observations.map(row => row.map(face => face.box)),
  };
  for (const { first, end, seen, clock, appearances } of shots) {
    signal.throwIfAborted();
    // Restore shot-local indices while retaining the portrait evidence keyed by track.
    for (const appearance of appearances) appearance.first -= first;
    const source = {
      startSeconds: input.sourceRange.startSeconds + first / fps,
      fps, displayWidth: width, displayHeight: height, parallelTracking, clipFrameCount: frameCount,
    };
    const recovered = await recoverClipFaceCoverage({
      appearances, observations: seen, sourceTimes: clock, source, confirmsIdentity,
    }, track, signal);
    const independent = independentFaceCoverage(shotFrames(supplemental, first, end), seen, clock);
    const shot = { ...recovered, fps, frames: end - first,
      observedFaceBoxes: shotFrames(result.observedFaceBoxes, first, end),
      ...(independent.length && { independentCoverage: independent }),
    };
    const upper = await recoverUpperBodyGaps(shot, clock, seen, source, track, signal);
    for (const [key, spans] of Object.entries({ ...recovered, independentCoverage: independent, upperBodyGaps: upper })) {
      if (!spans.length) continue;
      const output = result[key] ??= [];
      for (const span of spans) output.push(toClipSpan(span, first));
    }
  }
  matchFaceSubjects(result.appearances, input.analysis.references ?? []);
  return result;
}
module.exports = { analyzeFaceShots };
