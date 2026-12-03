"use strict";
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");
const {
  boxesByFrame,
  identifiedFaceTracks,
  mapFaceSpan,
} = require("./face-track-evidence.cjs");
const {
  matchPredictedFace,
  sameHead,
} = require("./face-measurement-match.cjs");
const { otherFaceMasks } = require("./other-face-masks.cjs");
const { followFace } = require("./track-face-from-region.cjs");
const { continueMeasuredFaces } = require("./continue-measured-faces.cjs");
const { STRONG_FACE_SCORE } = require("./face-appearances.cjs");
async function recoverUpperBodyGaps(
  analysis,
  times,
  observations,
  source,
  track,
  signal,
) {
  const occupied = boxesByFrame(otherFaceMasks(analysis, []));
  const heads = boxesByFrame(analysis.independentCoverage ?? []);
  const rows = times.map((_, f) => {
    const faces = analysis.observedFaceBoxes?.[f] ?? [];
    return [
      ...faces,
      ...(heads.get(f) ?? []).filter((b) => !faces.some((a) => sameHead(a, b))),
    ];
  });
  // A stable CSRT path can also follow clothing or a lamp. Follow consecutive
  // matched detections outward to find actual face evidence near either end.
  const confirmed = observations.map((row, frame) =>
    row
      .filter(
        (hit) =>
          hit.score >= STRONG_FACE_SCORE ||
          matchPredictedFace(hit.box, heads.get(frame) ?? []),
      )
      .map((hit) => hit.box),
  );
  function hasFaceEvidence(frame, box, direction) {
    const start = times[frame];
    while (Math.abs(times[frame] - start) <= 0.5) {
      if (matchPredictedFace(box, confirmed[frame])) return true;
      const next = frame + direction;
      if (!rows[next] || (times[next] - times[frame]) * direction <= 0) break;
      const hit = matchPredictedFace(box, rows[next]);
      if (!hit || matchPredictedFace(hit, rows[frame]) !== box) break;
      box = hit;
      frame = next;
    }
    return false;
  }
  const identified = identifiedFaceTracks(analysis);
  const previousAppearances = new Set();
  const recurringPeople = new Set();
  for (const { person } of analysis.appearances) {
    if (previousAppearances.has(person)) recurringPeople.add(person);
    previousAppearances.add(person);
  }
  const owners = new Map();
  for (const { first, boxes, person } of identified)
    boxes.forEach((box, i) => {
      const f = first + i,
        row = owners.get(f) ?? [];
      row.push({ box, person });
      owners.set(f, row);
    });
  const people = (f, box) =>
    new Set(
      owners
        .get(f)
        ?.filter((t) => sameHead(t.box, box))
        .map((t) => t.person),
    );
  const covered = (f, b) => occupied.get(f)?.some((a) => sameHead(a, b));
  const result = [];
  const verifiedStarts = new Set();
  async function closeGap(left, a, right, b, forward, leftPeople, rightPeople) {
    const backward = await followFace(source, right, b, left, track, signal);
    if (
      backward.length !== right - left + 1 ||
      matchPredictedFace(backward[right - left], rows[left]) !== a
    )
      return;
    const missing = new Set();
    const boxes = [];
    for (let f = left + 1; f < right; f++) {
      const x = forward[f - left],
        y = backward[right - f];
      if (faceBoxOverlap(x, y) < 0.55) return;
      const t = (f - left) / (right - left);
      const box = x.map((v, k) => v + (y[k] - v) * t);
      boxes.push(box);
      if (!covered(f, x) && !covered(f, y) && !covered(f, box)) missing.add(f);
    }
    const spans = mapFaceSpan({ first: left + 1, boxes }, (b, f) =>
      missing.has(f) ? b : undefined,
    );
    for (const span of spans) {
      const person =
        leftPeople.size && rightPeople.size ? [...leftPeople][0] : undefined;
      result.push({
        ...span,
        left: a,
        right: b,
        person,
        ...(span.boxes.length < boxes.length && {
          anchorFrames: [left, right],
        }),
      });
      span.boxes.forEach((box, i) => {
        const frame = span.first + i,
          row = occupied.get(frame) ?? [];
        row.push(box);
        occupied.set(frame, row);
      });
    }
    if (spans.length) verifiedStarts.add(a);
    return spans.length > 0;
  }
  // Limit extra native work on dense clips. Only spend a check on a measured, empty gap.
  let checks = 0;
  const budget = Math.min(120, Math.ceil(times.length / source.fps) * 8);
  anchored: for (let left = 0; left < rows.length - 2; left++) {
    signal.throwIfAborted();
    for (const a of rows[left]) {
      if (covered(left + 1, a)) continue;
      for (let right = left + 2; right < rows.length; right++) {
        if (times[right] <= times[right - 1] || times[left + 1] <= times[left])
          break;
        const b = matchPredictedFace(a, rows[right]);
        if (!b) {
          if (covered(right, a)) break;
          continue;
        }
        if (matchPredictedFace(b, rows[left]) !== a) break;
        const leftPeople = people(left, a),
          rightPeople = people(right, b);
        if (new Set([...leftPeople, ...rightPeople]).size > 1) break;
        if (!hasFaceEvidence(left, a, -1) && !hasFaceEvidence(right, b, 1))
          break;
        if (++checks > budget) break anchored;
        const forward = await followFace(source, left, a, right, track, signal);
        if (
          forward.length !== right - left + 1 ||
          matchPredictedFace(forward[right - left], rows[right]) !== b
        )
          break;
        await closeGap(left, a, right, b, forward, leftPeople, rightPeople);
        break;
      }
    }
  }
  // When the measured endpoints moved apart, locate the next sighting along
  // the CSRT path. A batch limits speculative decoding, not the gap duration.
  let batches = 0;
  const last = rows.findLastIndex((row) => row.length > 0);
  const allowanceAt = (frame) =>
    Math.min(budget, 2 + Math.ceil(((frame + 1) * budget) / Math.max(1, last)));
  function eligibleStart(frame, face) {
    if (verifiedStarts.has(face)) return;
    const next = matchPredictedFace(face, rows[frame + 1]);
    if (next && matchPredictedFace(next, rows[frame + 2])) return;
    const strongStart = hasFaceEvidence(frame, face, -1);
    if (
      strongStart ||
      (next &&
        frame > 0 &&
        times[frame] > times[frame - 1] &&
        matchPredictedFace(face, rows[frame - 1]))
    )
      return { strongStart };
  }
  function batchEnd(frame) {
    let end = frame;
    while (end < last && end - frame < 16 && times[end + 1] > times[end]) end++;
    return end;
  }
  // Only precompute the CSRT trajectory. Identity, coverage and the existing
  // check budget are evaluated in their original order.
  const ahead = new Map(),
    running = new Set();
  function prepareNext(left) {
    if (
      !source.parallelTracking ||
      ahead.size >= 2 ||
      running.size >= 2 ||
      batches >= budget
    )
      return;
    for (let f = left + 1; f < last - 1 && f <= left + 16; f++) {
      if (allowanceAt(f) <= batches) continue;
      for (const a of rows[f]) {
        if (ahead.has(a) || !eligibleStart(f, a)) continue;
        const end = batchEnd(f);
        if (end === f) continue;
        const work = followFace(source, f, a, end, track, signal);
        ahead.set(a, work);
        running.add(work);
        work.then(
          () => running.delete(work),
          () => running.delete(work),
        );
        return;
      }
    }
  }
  try {
    for (let left = 0; left < last - 1; left++) {
      signal.throwIfAborted();
      for (const past of rows[left - 1] ?? []) ahead.delete(past);
      const allowance = allowanceAt(left);
      for (const a of rows[left]) {
        if (batches >= allowance) break;
        const start = eligibleStart(left, a);
        if (!start) continue;
        const { strongStart } = start;
        let hasHole = false,
          hasCoverage = false;
        const forward = [a];
        let frame = left;
        while (frame < last) {
          if (batches >= allowance) break;
          ++batches;
          const end = batchEnd(frame);
          if (end === frame) break;
          prepareNext(left);
          const prepared = frame === left ? ahead.get(a) : undefined;
          const batch = await (prepared ??
            followFace(
              source,
              frame,
              forward[frame - left],
              end,
              track,
              signal,
            ));
          let finished = false;
          for (let i = 1; i < batch.length; i++) {
            const right = frame + i,
              box = batch[i];
            forward.push(box);
            const b = matchPredictedFace(box, rows[right]);
            if (b && hasHole) {
              const leftPeople = people(left, a),
                rightPeople = people(right, b);
              const subjects = new Set([...leftPeople, ...rightPeople]);
              if (subjects.size > 1) {
                finished = true;
                break;
              }
              // CSRT also follows static scenery. For weak endpoints, only repair
              // a partly masked path belonging to a card confirmed across appearances.
              const knownSubject = [...subjects].some((id) =>
                recurringPeople.has(id),
              );
              if (
                strongStart ||
                hasFaceEvidence(right, b, 1) ||
                (hasCoverage && knownSubject)
              ) {
                if (batches >= allowance) {
                  finished = true;
                  break;
                }
                ++batches;
                if (
                  await closeGap(
                    left,
                    a,
                    right,
                    b,
                    forward,
                    leftPeople,
                    rightPeople,
                  )
                ) {
                  finished = true;
                  break;
                }
              }
            }
            if (covered(right, box)) hasCoverage = true;
            else if (!b) hasHole = true;
            // Stop a continuous, measured run. Later gaps have their own start.
            if (
              b &&
              right > left + 1 &&
              matchPredictedFace(b, rows[right - 1])
            ) {
              finished = true;
              break;
            }
          }
          if (finished || batch.length !== end - frame + 1) break;
          frame = end;
        }
      }
    }
  } finally {
    await Promise.allSettled(running);
  }
  const tails = await continueMeasuredFaces(
    rows,
    times,
    occupied,
    people,
    source,
    track,
    signal,
  );
  return [...result, ...tails];
}

module.exports = { recoverUpperBodyGaps };
