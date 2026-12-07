"use strict";
const { faceTargetLaneLimit } = require("./face-target-graph.cjs");
const {
  faceCenterDistance,
  trackFaceMotion,
  trackFaceMotionPair,
} = require("./face-motion-track.cjs");
const { faceBoxOverlap } = require("./face-appearances.cjs");
const MAX_CONTINUATION_SECONDS = 0.34;
const MAX_EDGES = 96;
const CONCURRENT_EDGES = 3;
function faceBoxAt(appearance, frame) {
  return appearance.boxes[frame - appearance.first];
}
function overlaps(box, other, minimum) {
  return faceBoxOverlap(box, other) >= minimum;
}
function insideFrame([x, y, right, bottom]) {
  return x > 0 && y > 0 && right < 1 && bottom < 1;
}
function plausibleStep(previous, next) {
  return (
    insideFrame(next) &&
    next[2] > next[0] &&
    next[3] > next[1] &&
    overlaps(previous, next, 0.45)
  );
}
function boxesByFrame(spans, frames) {
  const result = Array.from({ length: frames }, () => []);
  for (const { first, boxes } of spans)
    boxes.forEach((box, i) => result[first + i].push(box));
  return result;
}
function isForegroundFace(face, box) {
  return (
    face[2] - face[0] >= 2.5 * (box[2] - box[0]) &&
    face[1] < box[3] &&
    box[1] < face[3]
  );
}
function centerX(box) {
  return (box[0] + box[2]) / 2;
}
async function followCorroboratedEdge(
  edge,
  source,
  observed,
  guards,
  trackRegion,
  signal,
) {
  const { appearance, direction, anchor, lastObserved, length } = edge;
  const end = lastObserved + direction * length;
  const early = direction < 0 && end === 0;
  const edgeBox = faceBoxAt(appearance, lastObserved);
  const foreground =
    direction > 0 &&
    observed[lastObserved + 1].find(
      (box) =>
        isForegroundFace(box, edgeBox) &&
        edgeBox[0] < box[2] &&
        edgeBox[2] > box[0],
    );
  if (!early && !foreground) return;
  const towardForeground = foreground
    ? Math.sign(centerX(foreground) - centerX(edgeBox))
    : 0;
  const seed = faceBoxAt(appearance, anchor);
  const [older, recent] = await trackFaceMotionPair(
    source,
    () =>
      trackFaceMotion(
        source,
        { frame: anchor, box: seed },
        end,
        trackRegion,
        signal,
      ),
    () =>
      trackFaceMotion(
        source,
        { frame: lastObserved, box: edgeBox },
        end,
        trackRegion,
        signal,
      ),
    Boolean,
  );
  if (!recent) return;
  const boxes = [];
  let independentObservation = false;
  let previous = edgeBox;
  for (let step = 0; step <= length; step++) {
    const frame = lastObserved + direction * step;
    const olderStep = Math.abs(frame - anchor);
    if (!older.hasObservation(olderStep) || !recent.hasObservation(step)) break;
    const a = older.boxAt(olderStep);
    const b = recent.boxAt(step);
    if (
      !overlaps(a, b, 0.58) ||
      faceCenterDistance(a, b) > 0.22 ||
      !plausibleStep(previous, a) ||
      !plausibleStep(previous, b)
    )
      break;
    if (!step) continue;
    if (
      observed[frame].some(
        (box) => !isForegroundFace(box, a) && faceCenterDistance(box, a) < 0.45,
      )
    )
      break;
    const box = a.map((value, i) => (value + b[i]) / 2);
    // When the background face disappears, a tracker can settle on the
    // adjacent walker moving away from the occlusion. End the mask there.
    if (
      towardForeground * (centerX(box) - centerX(previous)) <
      -0.15 * (box[2] - box[0])
    )
      break;
    independentObservation ||= guards[frame].some((guard) =>
      overlaps(box, guard, 0.5),
    );
    boxes.push(box);
    previous = box;
  }
  if (!boxes.length || (early && !independentObservation)) return;
  return {
    person: appearance.person,
    ...(foreground && { foregroundOcclusion: true }),
    first: direction > 0 ? lastObserved + 1 : lastObserved - boxes.length,
    boxes: direction > 0 ? boxes : boxes.reverse(),
  };
}
async function followEdge(edge, source, observed, guards, trackRegion, signal) {
  const { appearance, direction, anchor, lastObserved, length } = edge;
  const end = lastObserved + direction * length;
  const seed = faceBoxAt(appearance, anchor);
  const count = Math.abs(end - anchor) + 1;
  const result = await trackFaceMotion(
    source,
    { frame: anchor, box: seed },
    end,
    trackRegion,
    signal,
  );
  if (!result) return;
  let previous = seed;
  const boxes = [];
  for (let i = 1; i < count; i++) {
    if (!result.hasObservation(i) || result.needsReview(i)) break;
    const frame = anchor + i * direction;
    const box = result.boxAt(i);
    if (!plausibleStep(previous, box)) break;
    previous = box;
    const detection = faceBoxAt(appearance, frame);
    if (detection) {
      // A continuation must first track through a second, real observation.
      if (!overlaps(detection, box, 0.5)) return;
      continue;
    }
    if (observed[frame].some((other) => overlaps(box, other, 0.22))) break;
    // A corroborating privacy-only box can confirm position without taking
    // ownership of the continuation. A partial overlap can be another face.
    if (
      guards[frame].some(
        (other) => overlaps(box, other, 0.22) && !overlaps(box, other, 0.5),
      )
    )
      break;
    boxes.push(box);
  }
  if (!boxes.length) return;
  return {
    person: appearance.person,
    first: direction > 0 ? lastObserved + 1 : lastObserved - boxes.length,
    boxes: direction > 0 ? boxes : boxes.reverse(),
  };
}
// Corroborated moving returns constrain one-sided tracking: the tracker can
// stay on the stationary boundary after the subject has passed behind it.
function expectedReturnBoxes(appearances, links, times, expand) {
  const byPerson = new Map();
  for (const before of appearances) {
    const after = links?.get(before);
    if (!after) continue;
    const start = before.first + before.boxes.length - 1,
      end = after.first;
    if (times[end] - times[start] <= 0.2) continue;
    const a = expand(before.boxes.at(-1)),
      b = expand(after.boxes[0]);
    let frames = byPerson.get(before.person);
    if (!frames) {
      frames = new Map();
      byPerson.set(before.person, frames);
    }
    for (let f = start + 1; f < end; f++) {
      const weight = (times[f] - times[start]) / (times[end] - times[start]);
      frames.set(
        f,
        a.map((value, i) => value + weight * (b[i] - value)),
      );
    }
  }
  return byPerson;
}
async function continueFaceCoverage(
  appearances,
  guards,
  sourceTimes,
  source,
  trackRegion,
  signal,
  returnBoxes,
) {
  const frames = sourceTimes.length;
  const observed = boxesByFrame(appearances, frames);
  const guardBoxes = boxesByFrame(guards, frames);
  const reach = Math.floor(source.fps * MAX_CONTINUATION_SECONDS);
  const edges = appearances.flatMap((appearance) => {
    if (appearance.boxes.length < 3) return [];
    const first = appearance.first;
    const end = first + appearance.boxes.length - 1;
    return [-1, 1].flatMap((direction) => {
      const lastObserved = direction < 0 ? first : end;
      const anchor = lastObserved - 2 * direction;
      const next = lastObserved + direction;
      const length = Math.min(reach, direction < 0 ? first : frames - next);
      if (
        length <= 0 ||
        sourceTimes[anchor] === sourceTimes[lastObserved] ||
        !insideFrame(faceBoxAt(appearance, anchor)) ||
        !insideFrame(faceBoxAt(appearance, lastObserved)) ||
        observed[next].some((box) =>
          overlaps(faceBoxAt(appearance, lastObserved), box, 0.28),
        )
      )
        return [];
      return [{ appearance, direction, anchor, lastObserved, length }];
    });
  });
  const selected = edges
    .sort((a, b) => b.appearance.boxes.length - a.appearance.boxes.length)
    .slice(0, MAX_EDGES);
  const recovered = [];
  let cursor = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(selected.length, CONCURRENT_EDGES) },
      async () => {
        while (cursor < selected.length) {
          signal.throwIfAborted();
          const index = cursor++;
          try {
            recovered[index] = await followEdge(
              selected[index],
              source,
              observed,
              guardBoxes,
              trackRegion,
              signal,
            );
            if (!recovered[index]) {
              recovered[index] = await followCorroboratedEdge(
                selected[index],
                source,
                observed,
                guardBoxes,
                trackRegion,
                signal,
              );
            }
          } catch {
            signal.throwIfAborted();
          }
        }
      },
    ),
  );
  signal.throwIfAborted();
  const limit = faceTargetLaneLimit(source.clipFrameCount ?? frames);
  const occupied = observed.map((boxes, i) => [...boxes, ...guardBoxes[i]]);
  const result = [];
  for (const span of recovered) {
    if (!span) continue;
    let current;
    span.boxes.forEach((box, i) => {
      const frame = span.first + i;
      const at = occupied[frame];
      const expected = returnBoxes?.get(span.person)?.get(frame);
      if (
        expected &&
        !overlaps(box, expected, 0.2) &&
        !guardBoxes[frame].some((guard) => overlaps(box, guard, 0.5))
      ) {
        current = undefined;
        return;
      }
      if (
        at.length >= limit ||
        at.some(
          (other) =>
            faceCenterDistance(box, other) < 0.42 && overlaps(box, other, 0.3),
        )
      ) {
        current = undefined;
        return;
      }
      if (!current) {
        current = {
          person: span.person,
          ...(span.foregroundOcclusion && { foregroundOcclusion: true }),
          first: frame,
          boxes: [],
        };
        result.push(current);
      }
      current.boxes.push(box);
      at.push(box);
    });
  }
  return result;
}

module.exports = {
  MAX_CONTINUATION_SECONDS,
  continueFaceCoverage,
  expectedReturnBoxes,
};
