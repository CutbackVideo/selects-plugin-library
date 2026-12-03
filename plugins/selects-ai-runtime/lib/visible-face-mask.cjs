"use strict";
const {
  coversSelectedDetection,
  containsBox,
  intersect,
  matchPredictedFace,
  sameHead,
  supportingHead,
} = require("./face-measurement-match.cjs");
const { boxesByFrame } = require("./face-track-evidence.cjs");
const { boundsForFace } = require("./face-target-graph.cjs");
function subtract(box, face) {
  const hit = intersect(box, face);
  if (!hit) return [box];
  const [l, t, r, b] = box,
    [x, y, right, bottom] = hit;
  const pieces = [];
  if (t < y) pieces.push([l, t, r, y]);
  if (bottom < b) pieces.push([l, bottom, r, b]);
  if (l < x) pieces.push([l, y, x, bottom]);
  if (right < r) pieces.push([right, y, r, bottom]);
  return pieces;
}
/** Cut unchecked faces out of the padded mask before manual regions are applied. */
function visibleFaceMask(tracks, visible, analysis) {
  const selected = boxesByFrame(tracks);
  const supplemental = boxesByFrame([
    ...(analysis.coverageOnly ?? []),
    ...(analysis.independentCoverage ?? []),
  ]);
  const exclusions = new Map();
  for (const [frame, faces] of selected) {
    const others = [...(visible.get(frame) ?? [])];
    for (const box of [
      ...(supplemental.get(frame) ?? []),
      ...(analysis.observedFaceBoxes?.[frame] ?? []),
    ]) {
      if (!faces.some((face) => coversSelectedDetection(box, face)))
        others.push(box);
    }
    if (others.length) exclusions.set(frame, others);
  }
  return subtractVisibleFaces(tracks, exclusions);
}
// Two measured boxes can both claim the same edge pixels. Split only that
// overlap, along the axis separating their centers. Keep the middle half of
// the bystander's measurement even if the centers almost coincide.
function crossingCore(core, visible) {
  if (!intersect(core, visible)) return core;
  const result = [...core];
  const separation = (i) => {
    const width = core[i + 2] - core[i],
      other = visible[i + 2] - visible[i];
    return (visible[i] + other / 2 - core[i] - width / 2) / (width + other);
  };
  const axis = Math.abs(separation(0)) > Math.abs(separation(1)) ? 0 : 1;
  const size = core[axis + 2] - core[axis];
  const boundary = core[axis] + size * (0.5 + separation(axis));
  if (separation(axis) < 0)
    result[axis] = Math.max(
      core[axis],
      Math.min(core[axis] + size / 4, boundary),
    );
  else
    result[axis + 2] = Math.min(
      core[axis + 2],
      Math.max(core[axis + 2] - size / 4, boundary),
    );
  return result;
}
/** Reserve the measured part of a neighbouring face before cutting the
 * speaker's padded protection out of all masks. A predicted face alone cannot
 * override that protection. */
function speakerExclusions(visible, measured) {
  const speakers = visible.map((box) => matchPredictedFace(box, measured));
  return visible.flatMap((box, index) => {
    const padded = boundsForFace(box);
    const speaker = speakers[index];
    let pieces = [padded];
    if (speaker) {
      for (const neighbour of measured) {
        if (
          speakers.includes(neighbour) ||
          !intersect(padded, neighbour) ||
          sameHead(speaker, neighbour) ||
          containsBox(speaker, neighbour) ||
          containsBox(neighbour, speaker)
        )
          continue;
        const core = crossingCore(neighbour, speaker);
        pieces = pieces.flatMap((piece) => subtract(piece, core));
      }
    }
    return pieces;
  });
}
/** Confirm each recovered head once per frame, independent of how many masks overlap it. */
function visibleHeadFrames(sightings, bridges, measurements) {
  const frames = new Map();
  function add(spans, sighted) {
    for (const { first, boxes } of spans)
      boxes.forEach((box, i) => {
        const frame = first + i;
        const row = frames.get(frame) ?? {
          publicHeads: [],
          measurements: measurements[frame],
        };
        const confirmed =
          sighted || row.measurements.maskOrder.some((m) => sameHead(m, box));
        row.publicHeads.push({
          box,
          padded: boundsForFace(box),
          sighted,
          confirmed,
        });
        frames.set(frame, row);
      });
  }
  add(sightings, true);
  add(bridges, false);
  return frames;
}
// Matching masks yield to the public head. For a distinct pedestrian, cut
// only the overlap left outside the pedestrian's supported measurements.
function recoveredFaceCutouts(box, bounds, face, samples) {
  const overlap = intersect(bounds, face.padded);
  if (!overlap) return [];
  if (face.confirmed && sameHead(box, face.box)) return [overlap];
  const shared = intersect(bounds, face.box);
  if (!shared) return [];
  const supporting =
    face.confirmed || samples.heads.some((h) => sameHead(box, h))
      ? samples.maskOrder.filter((m) => sameHead(box, m))
      : [];
  let surplus = [shared];
  for (const core of supporting.length ? supporting : [box]) {
    const owner = supportingHead(core, samples.heads);
    if (face.confirmed && owner && sameHead(owner, face.box)) continue;
    const measured = owner ? intersect(core, owner) : core;
    const shield =
      face.sighted && supporting.length
        ? crossingCore(measured, face.box)
        : measured;
    surplus = surplus.flatMap((piece) => subtract(piece, shield));
  }
  return surplus;
}
function subtractVisibleFaces(tracks, exclusions, recovered) {
  return tracks.flatMap((track) => {
    let active = [];
    const result = [];
    track.boxes.forEach((box, i) => {
      const frame = track.first + i;
      const bounds = boundsForFace(box);
      let pieces = [bounds];
      for (const hole of exclusions.get(frame) ?? [])
        pieces = pieces.flatMap((piece) => subtract(piece, hole));
      const row = recovered?.get(frame);
      if (row)
        for (const face of row.publicHeads)
          for (const hole of recoveredFaceCutouts(
            box,
            bounds,
            face,
            row.measurements,
          ))
            pieces = pieces.flatMap((piece) => subtract(piece, hole));
      const clipped = pieces.length !== 1 || pieces[0] !== bounds;
      active = (clipped ? pieces : [box]).map((piece, lane) => {
        let span = active[lane];
        if (!span || !!span.boundsAreFinal !== clipped) {
          span = {
            first: frame,
            boxes: [],
            ...(clipped && { boundsAreFinal: true, unclippedBounds: [] }),
          };
          result.push(span);
        }
        span.boxes.push(piece);
        span.unclippedBounds?.push(bounds);
        return span;
      });
    });
    return result;
  });
}

module.exports = {
  visibleFaceMask,
  speakerExclusions,
  visibleHeadFrames,
  subtractVisibleFaces,
};
