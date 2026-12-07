"use strict";
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");

function edgeOf(track, direction, times) {
  const edge = direction > 0 ? track.boxes.length - 1 : 0;
  const frame = track.first + edge,
    next = frame + direction;
  if (next < 0 || next >= times.length || times[next] === times[frame]) return;
  let i = edge - direction;
  while (
    i >= 0 &&
    i < track.boxes.length &&
    times[track.first + i] === times[frame]
  )
    i -= direction;
  if (i < 0 || i >= track.boxes.length) return;
  const box = track.boxes[edge],
    prior = track.boxes[i];
  const step =
    (times[next] - times[frame]) / (times[frame] - times[track.first + i]);
  if (step > 2) return;
  const dx = ((box[0] + box[2] - prior[0] - prior[2]) * step) / 2;
  const dy = ((box[1] + box[3] - prior[1] - prior[3]) * step) / 2;
  return {
    frame,
    box,
    prediction: [box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy],
    person: track.person,
    track,
  };
}

// Require both moving track edges and a unique detector measurement on every
// intervening picture. Use the measured boxes for coverage without changing identity.
function measuredFaceGaps(tracks, observations, times, sameShotLinks, standalone) {
  const starts = new Map(),
    ends = [];
  const occupied = new Map();
  for (const track of tracks) {
    const start = edgeOf(track, -1, times),
      end = edgeOf(track, 1, times);
    if (start) {
      const row = starts.get(start.frame) ?? [];
      row.push(start);
      starts.set(start.frame, row);
    }
    if (end) ends.push(end);
  }
  if (!ends.length || !starts.size) return [];
  // Only index occupied boxes in the short intervals we may restore.
  for (const edge of ends) {
    for (
      let f = edge.frame + 1;
      f < times.length && times[f] - times[edge.frame] <= 0.16;
      f++
    ) {
      if (!occupied.has(f)) occupied.set(f, []);
    }
  }
  for (const track of tracks)
    track.boxes.forEach((box, i) => occupied.get(track.first + i)?.push(box));
  const forward = new Map(),
    reverse = new Map();
  for (const left of ends) {
    const first = left.frame + 1;
    let pictures = 0;
    for (
      let f = first;
      f < times.length && times[f] - times[left.frame] <= 0.16;
      f++
    ) {
      if (times[f] === times[f - 1]) continue;
      for (const right of starts.get(f) ?? []) {
        if (!pictures) continue;
        const owner = standalone?.has(left.track) ? left.track :
          standalone?.has(right.track) ? right.track : undefined;
        if (standalone && pictures !== 1) continue;
        // One missing source picture between observations of the same person.
        // Both track ends must predict the same face, and a unique measured
        // face must corroborate it. The measured box can shift on a profile.
        const corroborated =
          pictures === 1 &&
          sameShotLinks?.get(left.track) === right.track &&
          faceBoxOverlap(left.prediction, right.prediction) >= 0.65;
        const minOverlap = corroborated ? 0.2 : 0.3;
        const boxes = [];
        let centeredMeasurement = false;
        for (let k = first; k < f; k++) {
          const w =
            (times[k] - times[left.frame]) / (times[f] - times[left.frame]);
          const predicted = left.box.map((x, i) => x + (right.box[i] - x) * w);
          const nearby = observations[k].filter(
            (o) =>
              !o.interpolated && faceBoxOverlap(o.box, predicted) > minOverlap,
          );
          const primary = nearby.filter((o) => o.primary);
          const hits =
            primary.length === 1 &&
            nearby.every(
              (o) =>
                o === primary[0] ||
                faceBoxOverlap(o.box, primary[0].box) >= 0.25,
            )
              ? primary
              : nearby;
          if (hits.length !== 1) break;
          const overlap = faceBoxOverlap(hits[0].box, predicted);
          if (
            overlap < (corroborated ? minOverlap : 0.4) ||
            occupied
              .get(k)
              ?.some((box) => faceBoxOverlap(box, hits[0].box) > 0.2)
          )
            break;
          centeredMeasurement = hits[0].score >= 0.65 && overlap >= 0.65;
          boxes.push(hits[0].box);
        }
        // A single real sighting centered between both ends also supports
        // acceleration. Both one-sided predictions must still overlap it.
        const edgeOverlap = owner && centeredMeasurement ? 0.2 : 0.3;
        if (
          boxes.length !== f - first ||
          (!corroborated &&
            (faceBoxOverlap(left.prediction, boxes[0]) < edgeOverlap ||
              faceBoxOverlap(right.prediction, boxes.at(-1)) < edgeOverlap))
        )
          continue;
        const gap = { left, right, first, boxes, owner };
        forward.set(left, forward.has(left) ? null : gap);
        reverse.set(right, reverse.has(right) ? null : gap);
      }
      if (++pictures > 3) break;
    }
  }
  const spans = [];
  for (const gap of forward.values())
    if (gap && reverse.get(gap.right) === gap && (!standalone || gap.owner))
      spans.push({
        ...(standalone ? { owner: gap.owner } : { person: gap.left.person }),
        first: gap.first,
        boxes: gap.boxes,
      });
  return spans;
}
module.exports = { measuredFaceGaps };
