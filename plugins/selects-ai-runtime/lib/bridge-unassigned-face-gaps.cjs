"use strict";
const { faceTargetLaneLimit } = require("./face-target-graph.cjs");
const { confirmFaceMotion } = require("./bridge-face-tracks-with-motion.cjs");
const { faceCenterDistance } = require("./face-motion-track.cjs");
const { faceBoxOverlap } = require("./face-appearances.cjs");
const MAX_ANCHOR_SECONDS = 0.3;
const MAX_MOVING_SECONDS = 1;
const MAX_STEPS = 30;
const MAX_PAIRS = 48;
const MIN_DETECTION_SUPPORT = 0.55;
function addBoxes(frames, spans) {
  for (const { first, boxes } of spans)
    boxes.forEach((box, i) => frames[first + i].push(box));
}
function interpolate(a, b, fraction) {
  return a.map((edge, i) => edge + fraction * (b[i] - edge));
}
function followsMotion(left, right, earlier, later, times) {
  if (left.score === undefined || right.score === undefined) return false;
  if (faceCenterDistance(left.box, right.box) > 2.5) return false;
  const duration = times[right.frame] - times[left.frame];
  const project = (prior, anchor, scale) => {
    const dx = ((anchor[0] + anchor[2] - prior[0] - prior[2]) * scale) / 2;
    const dy = ((anchor[1] + anchor[3] - prior[1] - prior[3]) * scale) / 2;
    return [anchor[0] + dx, anchor[1] + dy, anchor[2] + dx, anchor[3] + dy];
  };
  const matches = (anchor, target, neighbors, dt) =>
    dt > 0 &&
    neighbors.some(
      (prior) =>
        faceBoxOverlap(prior, anchor) >= 0.45 &&
        faceCenterDistance(project(prior, anchor, duration / dt), target) <=
          0.85,
    );
  return (
    matches(
      left.box,
      right.box,
      earlier,
      times[left.frame] - times[left.frame - 1],
    ) ||
    matches(
      right.box,
      left.box,
      later,
      times[right.frame + 1] - times[right.frame],
    )
  );
}
function findPairs(sourceTimes, anchors, boxes, limit) {
  const pairs = [];
  const priorPair = new Map();
  const nextPair = new Map();
  const supported = (anchor, neighbor, minimum = MIN_DETECTION_SUPPORT) =>
    (anchor.score ?? 0) >= minimum ||
    (sourceTimes[anchor.frame] !== sourceTimes[neighbor] &&
      !!anchors[neighbor]?.some(
        ({ box, score }) =>
          (score ?? 0) >= minimum && faceBoxOverlap(anchor.box, box) >= 0.45,
      ));
  const hasNeighbor = (anchor, direction) =>
    [1, 2].some((step) =>
      boxes[anchor.frame + step * direction]?.some(
        (box) => faceBoxOverlap(anchor.box, box) >= 0.45,
      ),
    );
  const weakSupport = (anchor, direction) =>
    anchor.score !== undefined &&
    [1, 2, 3].some((step) =>
      supported(anchor, anchor.frame + step * direction, 0.5),
    );
  for (const [frame, row] of anchors.entries()) {
    for (const left of row) {
      if (!hasNeighbor(left, -1)) continue;
      for (
        let end = frame + 2;
        end < anchors.length && end <= frame + limit;
        end++
      ) {
        const elapsed = sourceTimes[end] - sourceTimes[frame];
        if (elapsed > MAX_MOVING_SECONDS + 1e-6) break;
        if (elapsed <= 0) continue;
        for (const right of anchors[end]) {
          if (
            (left.score === undefined && right.score === undefined) ||
            !hasNeighbor(right, 1)
          )
            continue;
          const weak =
            left.supplemental === true ||
            right.supplemental === true ||
            (!supported(left, frame - 1) && !supported(right, end + 1));
          if (
            weak &&
            (elapsed > MAX_ANCHOR_SECONDS + 1e-6 ||
              !weakSupport(left, -1) ||
              !weakSupport(right, 1))
          )
            continue;
          const moving =
            weak ||
            elapsed > MAX_ANCHOR_SECONDS + 1e-6 ||
            faceBoxOverlap(left.box, right.box) < 0.45;
          if (
            moving &&
            !followsMotion(
              left,
              right,
              boxes[frame - 1],
              boxes[end + 1],
              sourceTimes,
            )
          )
            continue;
          // A nearer box supplies evidence for a different gap, or the two
          // faces are too close to extend this one safely.
          const crossed = boxes
            .slice(frame + 1, end)
            .some((row, index) =>
              row.some((box) =>
                moving
                  ? faceCenterDistance(
                      interpolate(
                        left.box,
                        right.box,
                        (index + 1) / (end - frame),
                      ),
                      box,
                    ) < 0.45
                  : Math.max(
                      faceBoxOverlap(box, left.box),
                      faceBoxOverlap(box, right.box),
                    ) >= 0.2,
              ),
            );
          if (crossed) continue;
          pairs.push({ left, right, moving, weak });
          if (!moving) {
            nextPair.set(left, (nextPair.get(left) ?? 0) + 1);
            priorPair.set(right, (priorPair.get(right) ?? 0) + 1);
          }
        }
      }
    }
  }
  return pairs
    .filter(
      ({ left, right, moving }) =>
        moving || (nextPair.get(left) === 1 && priorPair.get(right) === 1),
    )
    .sort(
      (a, b) => b.right.frame - b.left.frame - (a.right.frame - a.left.frame),
    )
    .slice(0, MAX_PAIRS);
}
async function bridgeUnassignedFaceGaps(
  appearances,
  guards,
  directlyObserved,
  continuations,
  sourceTimes,
  source,
  trackRegion,
  signal,
  weakFacesAt = () => [],
) {
  const observed = new Map(
    directlyObserved.flatMap(({ boxes, score }) =>
      boxes.map((box) => [box, score]),
    ),
  );
  const boxes = sourceTimes.map(() => []);
  addBoxes(boxes, [...appearances, ...guards, ...continuations]);
  const anchors = sourceTimes.map(() => []);
  const guardBoxes = sourceTimes.map(() => []);
  addBoxes(guardBoxes, guards);
  for (const span of guards) {
    span.boxes.forEach((box, i) => {
      const score = observed.get(box);
      if (score !== undefined)
        anchors[span.first + i].push({ box, frame: span.first + i, score });
    });
  }
  for (const span of continuations) {
    // An already corroborated continuation can rejoin real detections. Two
    // estimated anchors by themselves never create another continuation.
    for (const i of new Set([0, span.boxes.length - 1])) {
      const frame = span.first + i;
      anchors[frame].push({ box: span.boxes[i], frame });
    }
  }
  for (const [frame, row] of guardBoxes.entries()) {
    if (!row.length) continue;
    for (const box of weakFacesAt(frame)) {
      if (
        anchors[frame].some((a) => faceCenterDistance(box, a.box) < 0.28) ||
        !row.some((guard) => faceCenterDistance(box, guard) <= 0.45)
      )
        continue;
      // The existing guard already covers this near-edge detection. The raw
      // box can seed motion, but cannot serve as the stronger detector anchor.
      anchors[frame].push({ box, frame, score: 0, supplemental: true });
    }
  }
  const pairs = findPairs(
    sourceTimes,
    anchors,
    boxes,
    Math.min(MAX_STEPS, Math.floor(source.fps * MAX_MOVING_SECONDS + 1e-6)),
  );
  const result = [];
  const budget = faceTargetLaneLimit(source.clipFrameCount ?? sourceTimes.length);
  const confirmed = [];
  const incoming = new Map();
  const outgoing = new Map();
  for (const pair of pairs) {
    const { left, right, moving, weak } = pair;
    const oneFrameWithLittleDisplacement =
      right.frame - left.frame === 2 &&
      left.score !== undefined &&
      right.score !== undefined &&
      faceCenterDistance(left.box, right.box) <= 0.25;
    signal.throwIfAborted();
    try {
      const patch = await confirmFaceMotion(
        {
          first: left.frame,
          last: right.frame,
          left: left.box,
          right: right.box,
        },
        source,
        trackRegion,
        signal,
        (frame) => boxes[frame],
        moving || oneFrameWithLittleDisplacement,
      );
      const first = left.frame + 1;
      if (!patch || patch.some((_, i) => boxes[first + i].length >= budget))
        continue;
      if (moving) {
        const supported = new Set(
          patch.flatMap((box, i) =>
            weakFacesAt(first + i).some(
              (evidence) => faceCenterDistance(box, evidence) < 0.33,
            )
              ? [sourceTimes[first + i]]
              : [],
          ),
        );
        if (supported.size < (weak || patch.length >= 12 ? 2 : 1)) continue;
      }
      confirmed.push({ ...pair, first, boxes: patch });
      outgoing.set(left, (outgoing.get(left) ?? 0) + 1);
      incoming.set(right, (incoming.get(right) ?? 0) + 1);
    } catch {
      signal.throwIfAborted();
    }
  }
  const added = sourceTimes.map(() => []);
  for (const { left, right, first, boxes: patch } of confirmed) {
    if (outgoing.get(left) !== 1 || incoming.get(right) !== 1) continue;
    if (
      patch.some((box, i) => {
        const frame = first + i;
        return (
          added[frame].length + boxes[frame].length >= budget ||
          added[frame].some((other) => faceBoxOverlap(box, other) >= 0.2)
        );
      })
    )
      continue;
    patch.forEach((box, i) => added[first + i].push(box));
    result.push({ first, boxes: patch });
  }
  return result;
}

module.exports = { bridgeUnassignedFaceGaps };
