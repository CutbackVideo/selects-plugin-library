"use strict";
function boxesByFrame(spans) {
  const rows = new Map();
  for (const { first, boxes } of spans)
    boxes.forEach((box, i) => {
      const row = rows.get(first + i);
      if (row) row.push(box);
      else rows.set(first + i, [box]);
    });
  return rows;
}
/** A discarded picture ends the span. Never join boxes across a missing frame. */
function mapFaceSpan({ first, boxes }, atFrame) {
  const spans = [];
  let active;
  boxes.forEach((box, i) => {
    const next = atFrame(box, first + i);
    if (!next) {
      active = undefined;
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
  const index = new Map();
  for (const { person, first, boxes } of tracks) {
    const frames = index.get(person) ?? new Set();
    boxes.forEach((_, i) => frames.add(first + i));
    index.set(person, frames);
  }
  return index;
}
/** A motion estimate belongs to a person only on frames their card doesn't cover.
 * Both blur modes use this precedence before applying their own visibility rules. */
function identifiedFaceTracks(
  analysis,
  include = () => true,
  motionBox = (box) => box,
) {
  const observed = analysis.appearances.filter(include);
  const frames = framesByPerson(observed);
  const tracks = [...observed];
  for (const track of analysis.continuations ?? []) {
    if (!include(track)) continue;
    const seen = frames.get(track.person);
    const spans = mapFaceSpan(track, (box, frame) =>
      seen?.has(frame) ? undefined : motionBox(box, frame, track),
    );
    for (const span of spans) tracks.push({ ...span, person: track.person });
  }
  return tracks;
}
function faceMeasurementsByFrame(analysis) {
  const heads = boxesByFrame(analysis.independentCoverage ?? []);
  const guards = boxesByFrame(analysis.coverageOnly ?? []);
  return Array.from({ length: analysis.frames }, (_, frame) => {
    const primary = analysis.observedFaceBoxes?.[frame] ?? [];
    const independent = heads.get(frame) ?? [];
    return {
      primary,
      heads: independent,
      guards: guards.get(frame) ?? [],
      // Tied trajectory matches prefer the primary detector. Mask clipping
      // preserves independent head bounds before considering raw face boxes.
      trackingOrder: [...primary, ...independent],
      maskOrder: [...independent, ...primary],
    };
  });
}

module.exports = {
  boxesByFrame,
  mapFaceSpan,
  framesByPerson,
  identifiedFaceTracks,
  faceMeasurementsByFrame,
};
