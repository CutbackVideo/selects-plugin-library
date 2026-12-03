"use strict";
const { faceCenterDistance } = require("./face-motion-track.cjs");
const MAX_TRACKED_STEPS = 36;
const MAX_CHECKS = 80;
const MAX_EDGE_DELAY = 0.12 + 1e-6;
function distinctSourceFrames(sightings, times) {
  return new Set(sightings.map(({ frame }) => times[frame])).size;
}
function corroboratingPrefix(left, previous, times) {
  if (
    previous &&
    previous.score >= 0.5 &&
    left.frame - previous.frame <= 2 &&
    times[left.frame] > times[previous.frame] &&
    faceCenterDistance(left.box, previous.box) <= 0.25
  )
    return previous;
}
function gapsBetweenAnchors(track, anchors, times) {
  const candidates = [];
  for (let i = 1; i < anchors.length; i++) {
    const left = track[anchors[i - 1]];
    const right = track[anchors[i]];
    const steps = right.frame - left.frame;
    const seconds = times[right.frame] - times[left.frame];
    if (
      steps <= 1 ||
      steps > MAX_TRACKED_STEPS ||
      seconds <= 0 ||
      seconds > 0.7
    )
      continue;
    const evidence = track.slice(anchors[i - 1] + 1, anchors[i]);
    if (seconds > 0.3 + 1e-6 && distinctSourceFrames(evidence, times) < 2)
      continue;
    if (!evidence.length && faceCenterDistance(left.box, right.box) > 0.65)
      continue;
    const previous = corroboratingPrefix(left, track[anchors[i - 2]], times);
    candidates.push({ left, right, evidence, ...(previous && { previous }) });
  }
  return candidates;
}
function touchesReliableTrack(near, end, anchored) {
  return (
    near.score >= 0.46 &&
    Math.abs(near.frame - end.frame) === 1 &&
    faceCenterDistance(near.box, end.box) <= 0.14 &&
    anchored.filter(
      (hit) => Math.abs(hit.frame - end.frame) <= 4 && hit.score >= 0.5,
    ).length >= 2
  );
}
function gapsAtEdge(track, anchored, times, direction) {
  const trailing = direction === 1;
  const end = trailing ? anchored.at(-1) : anchored[0];
  const nearby = track.filter((hit) => {
    const elapsed = direction * (times[hit.frame] - times[end.frame]);
    return (
      elapsed > 0 &&
      elapsed <= 0.92 &&
      Math.abs(hit.frame - end.frame) <= MAX_TRACKED_STEPS
    );
  });
  const near = trailing ? nearby[0] : nearby.at(-1);
  if (!near) return [];
  const delay = Math.abs(times[near.frame] - times[end.frame]);
  if (delay > MAX_EDGE_DELAY) {
    if (!trailing || delay > 0.21) return [];
    const previous = corroboratingPrefix(end, anchored.at(-2), times);
    return previous
      ? [{ left: end, right: near, evidence: [], previous, prefixOnly: true }]
      : [];
  }
  const short = nearby.filter(
    (hit) => Math.abs(times[hit.frame] - times[end.frame]) <= 0.64,
  );
  const windows = short.length === nearby.length ? [short] : [short, nearby];
  const candidates = [];
  for (const sightings of windows) {
    const minimum = sightings.length > short.length ? 7 : 4;
    const hasEnoughEvidence =
      distinctSourceFrames(sightings, times) >= minimum &&
      sightings.some((hit) => hit.score >= 0.45);
    if (
      !hasEnoughEvidence &&
      !(sightings.length === 1 && touchesReliableTrack(near, end, anchored))
    )
      continue;
    const far = trailing ? sightings.at(-1) : sightings[0];
    candidates.push({
      left: trailing ? end : far,
      right: trailing ? far : end,
      evidence: sightings.filter((hit) => hit !== far),
    });
  }
  return candidates;
}
function support({ left, right, evidence }) {
  return (
    Number(left.covered && right.covered) * 3 +
    left.score +
    right.score +
    Math.min(3, evidence.length) * 0.15
  );
}
function findObservedFaceGaps(tracks, times) {
  const candidates = [];
  for (const track of tracks) {
    const indices = track.flatMap(({ covered }, index) =>
      covered ? [index] : [],
    );
    const anchored = indices.map((index) => track[index]);
    if (
      distinctSourceFrames(anchored, times) < 3 ||
      !anchored.some((hit) => hit.score >= 0.5)
    )
      continue;
    // Preserve this order when two candidates have equal support.
    candidates.push(
      ...gapsBetweenAnchors(track, indices, times),
      ...gapsAtEdge(track, anchored, times, -1),
      ...gapsAtEdge(track, anchored, times, 1),
    );
  }
  return candidates
    .sort((a, b) => support(b) - support(a))
    .slice(0, MAX_CHECKS);
}

module.exports = { findObservedFaceGaps };
