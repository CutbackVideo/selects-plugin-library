"use strict";
const { unassignedFaceCards, appendUnassignedCards } = require("./unassigned-face-cards.cjs");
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
  const { detectionPages, samples, observations, supplemental, times, width, height, model, starts } = evidence;
  const { readPictures, embed, track, parallelTracking, signal } = services;
  const { fps, frameCount } = input.analysis;
  const shots = [], portraits = [];
  const shotEvidence = (first, end) => detectionPages ? detectionPages.shot(first,end,width,height) :
    {seen:shotFrames(observations,first,end),coverage:shotFrames(supplemental,first,end)};
  const boundaries = [...starts, frameCount];
  let first = 0;
  for (const end of boundaries) {
    const {seen} = await shotEvidence(first,end);
    const clock = shotFrames(times, first, end);
    const unassigned = [];
    const appearances = groupFaceAppearances(seen, clock, unassigned);
    // Portrait sampling and person IDs belong to the entire clip.
    for (const appearance of appearances) {
      appearance.first += first;
      portraits.push(appearance);
    }
    shots.push({ first, end, appearances, unassigned });
    first = end;
  }
  const sameShotLinks = new Map();
  const confirmsIdentity = await groupFacePortraits(readPictures, portraits,
    samples, width, height, signal, times, embed, fps, starts, sameShotLinks);
  const result = {
    detectorVersion: FACE_DETECTION_VERSION, detectorModel: model, fps, frames: frameCount,
    ...(starts.length && { shotStarts: starts }),
    appearances: [], observedFaceBoxes: [],
  };
  const cards = [];
  for (const { first, end, appearances, unassigned } of shots) {
    signal.throwIfAborted();
    const {seen,coverage} = await shotEvidence(first,end);
    const clock = shotFrames(times,first,end);
    const boxes = seen.map(row => row.map(face => face.box));
    for(const row of boxes) result.observedFaceBoxes.push(row);
    // Restore shot-local indices while retaining the portrait evidence keyed by track.
    for (const appearance of appearances) appearance.first -= first;
    const source = {
      startSeconds: input.sourceRange.startSeconds + first / fps,
      fps, displayWidth: width, displayHeight: height, parallelTracking, clipFrameCount: frameCount,
    };
    const recovered = await recoverClipFaceCoverage({
      appearances, observations: seen, sourceTimes: clock, source, confirmsIdentity, sameShotLinks,
    }, track, signal);
    for (const card of unassignedFaceCards(unassigned, appearances, recovered, seen, clock, width, height)) {
      cards.push({ ...card, first: card.first + first, portraitFrame: card.portraitFrame + first });
    }
    const independent = independentFaceCoverage(coverage, seen, clock);
    const shot = { ...recovered, fps, frames: end - first,
      observedFaceBoxes: boxes,
      ...(independent.length && { independentCoverage: independent }),
    };
    const upper = await recoverUpperBodyGaps(shot, clock, seen, source, track, signal);
    for (const [key, spans] of Object.entries({ ...recovered, independentCoverage: independent, upperBodyGaps: upper })) {
      if (!spans.length) continue;
      const output = result[key] ??= [];
      for (const span of spans) output.push(toClipSpan(span, first));
    }
  }
  await appendUnassignedCards(result.appearances, cards, readPictures, signal);
  matchFaceSubjects(result.appearances, input.analysis.references ?? []);
  return result;
}
module.exports = { analyzeFaceShots };
