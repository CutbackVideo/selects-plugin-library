"use strict";
const {
  interpolateFaceGuardGaps,
} = require("./interpolate-face-guard-gaps.cjs");
const { recoveredVisibleFaces } = require("./visible-face-continuity.cjs");
const {
  speakerExclusions,
  subtractVisibleFaces,
  visibleHeadFrames,
} = require("./visible-face-mask.cjs");
const {
  boxesByFrame,
  faceMeasurementsByFrame,
  identifiedFaceTracks,
  mapFaceSpan,
} = require("./face-track-evidence.cjs");
const { containsBox } = require("./face-measurement-match.cjs");
/** Direct sightings supersede motion estimates for the same person and frame. */
function otherFaceMasks(analysis, selected) {
  const keep = new Set(selected);
  const identified = identifiedFaceTracks(analysis);
  const visible = identified.filter((track) => keep.has(track.person));
  const others = identified.filter((track) => !keep.has(track.person));
  const protectedFaces = boxesByFrame(visible);
  const times = Array.from(
    { length: analysis.frames },
    (_, i) => i / analysis.fps,
  );
  const covered = boxesByFrame(others);
  const anonymous = [];
  function append(first, boxes) {
    const spans = mapFaceSpan({ first, boxes }, (box, frame) => {
      const row = covered.get(frame) ?? [];
      if (
        row.some((other) => containsBox(other, box)) ||
        protectedFaces.get(frame)?.some((other) => containsBox(other, box))
      )
        return;
      row.push(box);
      covered.set(frame, row);
      return box;
    });
    for (const span of spans) anonymous.push(span);
  }
  for (const spans of [
    analysis.coverageOnly,
    analysis.independentCoverage,
    analysis.observedContinuations,
    analysis.guardContinuations,
  ])
    for (const { first, boxes } of spans ?? []) append(first, boxes);
  if (analysis.independentCoverage?.length) {
    for (const missing of [1, 2])
      for (const { first, boxes } of interpolateFaceGuardGaps(
        analysis.independentCoverage,
        times,
        missing,
      ))
        append(first, boxes);
  }
  for (const { recoveredPrefix } of analysis.appearances)
    if (recoveredPrefix) append(recoveredPrefix.first, recoveredPrefix.boxes);
  analysis.observedFaceBoxes?.forEach((row, frame) => {
    for (const box of row) append(frame, [box]);
  });
  const tracks = [...others, ...anonymous];
  if (!visible.length) return subtractVisibleFaces(tracks, protectedFaces);
  const measurements = faceMeasurementsByFrame(analysis);
  const { sightings, bridges } = recoveredVisibleFaces(
    analysis.fps,
    measurements,
    visible,
  );
  const adjacent = interpolateFaceGuardGaps(visible, times);
  for (const [frame, boxes] of protectedFaces)
    protectedFaces.set(
      frame,
      speakerExclusions(boxes, measurements[frame].primary),
    );
  return subtractVisibleFaces(
    tracks,
    protectedFaces,
    visibleHeadFrames([...sightings, ...adjacent], bridges, measurements),
  );
}

module.exports = { otherFaceMasks };
