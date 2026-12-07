"use strict";
const {
  assignAdjacentFaceGuards,
} = require("./assign-adjacent-face-guards.cjs");
const {
  bridgeFaceTracksWithMotion,
} = require("./bridge-face-tracks-with-motion.cjs");
const {
  bridgeUnassignedFaceGaps,
} = require("./bridge-unassigned-face-gaps.cjs");
const {
  completeMotionVerifiedCoverage,
} = require("./complete-motion-verified-coverage.cjs");
const { continueFaceCoverage, expectedReturnBoxes } = require("./continue-face-coverage.cjs");
const { measuredFaceGaps } = require("./measured-face-gaps.cjs");
const { shortFaceGapCoverage } = require("./face-appearances.cjs");
const {
  packFaceCoverage,
  protectUnassignedFaces,
} = require("./face-coverage-only.cjs");
const { reuseFaceMotionRequests } = require("./face-motion-requests.cjs");
const {
  interpolateFaceGuardGaps,
} = require("./interpolate-face-guard-gaps.cjs");
const {
  recoverFaceCoverageFromObservations,
} = require("./recover-face-coverage-from-observations.cjs");
const { recoverFaceTrackStarts } = require("./recover-face-track-starts.cjs");
async function recoverClipFaceCoverage(
  { appearances, observations, sourceTimes, source, confirmsIdentity, sameShotLinks },
  runTracking,
  signal,
) {
  const trackRegion =
    runTracking && reuseFaceMotionRequests(runTracking, signal);
  const { displayWidth: width, displayHeight: height } = source;
  const shortGaps = shortFaceGapCoverage(
    appearances,
    sourceTimes,
    confirmsIdentity,
  );
  const coverage = protectUnassignedFaces(
    observations,
    sourceTimes,
    appearances,
  );
  // Expand the effect bounds after portraits and identity comparisons use the raw boxes.
  const margin = (Math.max(width, height) / 640) * 8;
  const expand = ([x, y, r, b]) => {
    const dx = Math.min((r - x) / 2, margin / width);
    const dy = Math.min((b - y) / 2, margin / height);
    return [
      Math.max(0, x - dx),
      Math.max(0, y - dy),
      Math.min(1, r + dx),
      Math.min(1, b + dy),
    ];
  };
  const expandSpan = (span) => ({
    first: span.first,
    boxes: span.boxes.map(expand),
  });
  const measuredGaps = measuredFaceGaps(appearances, observations, sourceTimes, sameShotLinks);
  const protectedGaps = shortGaps.coverageOnly.map(expandSpan);
  let tracked = appearances.map((appearance) => ({
    ...appearance,
    boxes: appearance.boxes.map(expand),
  }));
  if (trackRegion) {
    // Portrait evidence belongs to the original observed segment.
    const observedSegment = new Map(
      tracked.map((track, index) => [track, appearances[index]]),
    );
    const bridged = await bridgeFaceTracksWithMotion(
      tracked,
      source,
      trackRegion,
      signal,
      (before, after) =>
        confirmsIdentity(
          observedSegment.get(before),
          observedSegment.get(after),
        ),
    );
    protectedGaps.push(...bridged.coverageOnly);
    tracked = await recoverFaceTrackStarts(
      bridged.appearances,
      source,
      trackRegion,
      signal,
      sourceTimes,
    );
  }
  for (const span of [...shortGaps.verified, ...measuredGaps]) {
    const end = span.first + span.boxes.length;
    const alreadyTracked = tracked.some(
      (track) =>
        track.person === span.person &&
        track.first <= span.first &&
        track.first + track.boxes.length >= end,
    );
    if (!alreadyTracked)
      tracked.push({ ...expandSpan(span), person: span.person });
  }
  tracked = tracked.map((track) => {
    if (!track.recoveredPrefix) return track;
    const { recoveredPrefix, ...observed } = track;
    protectedGaps.push(recoveredPrefix);
    return observed;
  });
  const observedGuards = coverage.map((span) => ({
    ...expandSpan(span),
    score: span.score,
  }));
  const coverageOnly = packFaceCoverage(observations.length, tracked, [
    ...protectedGaps,
    ...observedGuards,
  ], source.clipFrameCount);
  const interpolated = interpolateFaceGuardGaps(observedGuards, sourceTimes);
  if (!trackRegion) {
    return {
      appearances: tracked,
      ...(coverageOnly.length && { coverageOnly }),
      ...(interpolated.length && { observedContinuations: interpolated }),
    };
  }
  // Resolve card ownership before using these masks to constrain later recovery.
  const { appearances: assigned, guards } = await assignAdjacentFaceGuards(
    tracked,
    coverageOnly,
    observedGuards,
    sourceTimes,
    source,
    trackRegion,
    signal,
  );
  const continuations = await continueFaceCoverage(
    assigned,
    guards,
    sourceTimes,
    source,
    trackRegion,
    signal,
    expectedReturnBoxes(appearances, sameShotLinks, sourceTimes, expand),
  );
  const detections = observations.map((row) =>
    row.map(({ box, score }) => ({ box: expand(box), score })),
  );
  const guardContinuations = await bridgeUnassignedFaceGaps(
    assigned,
    guards,
    observedGuards,
    continuations,
    sourceTimes,
    source,
    trackRegion,
    signal,
    (frame) => detections[frame].map(({ box }) => box),
  );
  const protectedSpans = [
    ...assigned,
    ...guards,
    ...continuations,
    ...guardContinuations,
  ];
  const observedContinuations = await recoverFaceCoverageFromObservations(
    protectedSpans,
    detections,
    sourceTimes,
    source,
    trackRegion,
    signal,
  );
  const completed = await completeMotionVerifiedCoverage(
    observedContinuations,
    protectedSpans,
    detections,
    sourceTimes,
    source,
    trackRegion,
    signal,
  );
  observedContinuations.push(...completed);
  for (const span of interpolated) observedContinuations.push(span);
  return {
    appearances: assigned,
    ...(guards.length && { coverageOnly: guards }),
    ...(continuations.length && { continuations }),
    ...(guardContinuations.length && { guardContinuations }),
    ...(observedContinuations.length && { observedContinuations }),
  };
}

module.exports = { recoverClipFaceCoverage };
