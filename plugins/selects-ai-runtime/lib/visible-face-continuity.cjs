"use strict";
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");
const {
  containsBox,
  matchPredictedFace,
} = require("./face-measurement-match.cjs");
const { framesByPerson } = require("./face-track-evidence.cjs");
function center(box, axis) {
  return (box[axis] + box[axis + 2]) / 2;
}
function measuredEdgeGuard(prediction, anchor, previous, current) {
  const guard = matchPredictedFace(prediction, current.guards);
  if (!guard || faceBoxOverlap(anchor, guard) < 0.45) return;
  const inside = current.primary.filter((box) => containsBox(guard, box));
  if (
    inside.length === 1 &&
    matchPredictedFace(guard, [anchor, ...previous.guards]) === anchor
  )
    return guard;
}
function translate(box, dx, dy) {
  return [box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy];
}
// A longer gap requires a second stationary measurement on the far side.
function stationaryMatch(anchor, hit, following) {
  const next = matchPredictedFace(hit, following);
  return (
    next &&
    faceBoxOverlap(hit, anchor) >= 0.65 &&
    faceBoxOverlap(hit, next) >= 0.65
  );
}
/** Follow measured heads beyond a card and record the gaps bracketed by
 * reciprocal matches. A bridge alone cannot identify a face. */
function recoveredVisibleFaces(fps, rows, selectedTracks) {
  const sightings = [];
  const bridges = [];
  const gap = Math.max(1, Math.round(fps / 4));
  const stationaryGap = Math.max(gap, Math.round(fps * 0.75));
  const known = framesByPerson(selectedTracks);
  function followEdge(first, boxes, dir, observed) {
    const edge = dir < 0 ? 0 : boxes.length - 1;
    let last = first + edge;
    let box = boxes[edge];
    const prior = boxes[edge - dir];
    let vx = center(box, 0) - center(prior, 0),
      vy = center(box, 1) - center(prior, 1);
    for (
      let f = last + dir;
      f >= 0 && f < rows.length && !observed.has(f);
      f += dir
    ) {
      const dt = Math.abs(f - last);
      if (dt > stationaryGap) break;
      const dx = dt > gap ? 0 : vx * dt,
        dy = dt > gap ? 0 : vy * dt;
      const predicted = translate(box, dx, dy);
      const hit = matchPredictedFace(predicted, rows[f].trackingOrder);
      if (!hit) {
        // A face-sized measurement can be too small to match a padded card.
        // At its edge use the same-scale guard as a bridge to that measurement.
        // This evidence is local to one frame and never seeds a longer track.
        if (dt === 1 && last === first + edge) {
          const guard = measuredEdgeGuard(predicted, box, rows[last], rows[f]);
          if (guard) sightings.push({ first: f, boxes: [guard] });
        }
        continue;
      }
      if (
        dt > gap &&
        !stationaryMatch(box, hit, rows[f + dir]?.trackingOrder ?? [])
      )
        continue;
      const back = translate(hit, -dx, -dy);
      const reverse = matchPredictedFace(back, [
        box,
        ...rows[last].trackingOrder,
      ]);
      if (!reverse || faceBoxOverlap(reverse, box) < 0.5) continue;
      if (dt > 1) {
        // Both ends were measured and passed the reverse match.
        const firstBox = f < last ? hit : box;
        const lastBox = f < last ? box : hit;
        bridges.push({
          first: Math.min(f, last) + 1,
          boxes: Array.from({ length: dt - 1 }, (_, i) =>
            firstBox.map((v, axis) => v + (lastBox[axis] - v) * ((i + 1) / dt)),
          ),
        });
      }
      sightings.push({ first: f, boxes: [hit] });
      vx = 0.5 * vx + (0.5 * (center(hit, 0) - center(box, 0))) / dt;
      vy = 0.5 * vy + (0.5 * (center(hit, 1) - center(box, 1))) / dt;
      box = hit;
      last = f;
    }
  }
  for (const { person, first, boxes } of selectedTracks) {
    if (boxes.length < 2) continue;
    const observed = known.get(person);
    followEdge(first, boxes, -1, observed);
    followEdge(first, boxes, 1, observed);
  }
  return { sightings, bridges };
}

module.exports = { recoveredVisibleFaces };
