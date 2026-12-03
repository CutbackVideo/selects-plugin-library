"use strict";
const { faceTargetLaneLimit } = require("./face-target-graph.cjs");
const {
  trackFaceMotion,
  trackFaceMotionPair,
} = require("./face-motion-track.cjs");
const { faceBoxOverlap } = require("./face-appearances.cjs");
const MAX_TRACKS = 8;
const MAX_RECOVERY_SECONDS = 10;
const CONCURRENT_TRACKS = 3;
const MIN_MATCH_FRAMES = 5;
const MIN_OVERLAP = 0.5;
function validBox([x, y, r, b]) {
  return [x, y, r, b].every(Number.isFinite) && r > x && b > y;
}
function earlierObservationRanges(first, before, sightings, person) {
  return sightings.flatMap((sighting) => {
    if (sighting.person === person) return [];
    const start = Math.max(first, sighting.first);
    const end = Math.min(before, sighting.first + sighting.boxes.length);
    const needed = Math.max(
      MIN_MATCH_FRAMES,
      Math.ceil(sighting.boxes.length * 0.6),
    );
    return end - start >= needed ? [{ sighting, start, end, needed }] : [];
  });
}
function hasEarlierObservation(recovered, ranges) {
  return ranges.some(({ sighting, start, end, needed }) => {
    start = Math.max(recovered.first, start);
    if (end - start < needed) return false;
    let consecutive = 0;
    for (let frame = start; frame < end; frame++) {
      const estimated = recovered.boxes[frame - recovered.first];
      const observed = sighting.boxes[frame - sighting.first];
      consecutive =
        faceBoxOverlap(estimated, observed) >= MIN_OVERLAP
          ? consecutive + 1
          : 0;
      if (consecutive >= needed) return true;
    }
    return false;
  });
}
function reservePrefix(span, counts, limit) {
  const end = span.first + span.boxes.length;
  for (let i = span.first; i < end; i++) {
    if (counts[i] >= limit) return false;
  }
  for (let i = span.first; i < end; i++) counts[i]++;
  return true;
}
async function recoverStart(
  track,
  observations,
  source,
  anchorInterval,
  trackRegion,
  signal,
) {
  const start = Math.max(
    0,
    track.first - Math.ceil(MAX_RECOVERY_SECONDS * source.fps),
  );
  // Even a perfect trajectory cannot pass without enough earlier detections.
  const ranges = earlierObservationRanges(
    start, track.first, observations, track.person,
  );
  if (!ranges.length) return;
  const frames = track.first - start + 1;
  const [first, second] = await trackFaceMotionPair(
    source,
    () =>
      trackFaceMotion(
        source,
        { frame: track.first, box: track.boxes[0] },
        start,
        trackRegion,
        signal,
      ),
    () =>
      trackFaceMotion(
        source,
        {
          frame: track.first + anchorInterval,
          box: track.boxes[anchorInterval],
        },
        start,
        trackRegion,
        signal,
      ),
    Boolean,
  );
  if (!second) return;
  const boxes = [];
  for (let step = 0; step < frames; step++) {
    const secondStep = step + anchorInterval;
    // Independent starting observations can corroborate frames marked for review.
    if (!first.hasObservation(step) || !second.hasObservation(secondStep))
      break;
    const a = first.boxAt(step);
    const b = second.boxAt(secondStep);
    if (!validBox(a) || !validBox(b) || faceBoxOverlap(a, b) < MIN_OVERLAP)
      break;
    if (step === 0) continue;
    boxes.push(a.map((edge, i) => Math.max(0, Math.min(1, (edge + b[i]) / 2))));
  }
  if (boxes.length < MIN_MATCH_FRAMES) return;
  const recovered = {
    first: track.first - boxes.length,
    boxes: boxes.reverse(),
  };
  if (!hasEarlierObservation(recovered, ranges)) return;
  return recovered;
}
async function recoverFaceTrackStarts(
  tracks,
  source,
  trackRegion,
  signal,
  sourceTimes,
) {
  const anchorInterval = Math.max(
    MIN_MATCH_FRAMES,
    Math.round(source.fps * 0.32),
  );
  const candidates = tracks
    .filter(
      ({ first, boxes }) =>
        first >= MIN_MATCH_FRAMES &&
        boxes.length > anchorInterval &&
        sourceTimes[first + anchorInterval] > sourceTimes[first] &&
        tracks.some(
          (other) =>
            other.first < first && other.boxes.length >= MIN_MATCH_FRAMES,
        ),
    )
    .sort((a, b) => b.boxes.length - a.boxes.length)
    .slice(0, MAX_TRACKS);
  if (!candidates.length) return tracks;
  const recovered = new Map();
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(CONCURRENT_TRACKS, candidates.length) },
      async () => {
        while (next < candidates.length) {
          const candidate = candidates[next++];
          signal.throwIfAborted();
          try {
            const track = await recoverStart(
              candidate,
              tracks,
              source,
              anchorInterval,
              trackRegion,
              signal,
            );
            if (track) recovered.set(candidate, track);
          } catch {
            signal.throwIfAborted();
            // Keep the detected region when the motion worker cannot validate it.
          }
        }
      },
    ),
  );
  signal.throwIfAborted();
  if (!recovered.size) return tracks;
  const counts = new Uint32Array(sourceTimes.length);
  for (const { first, boxes } of tracks) {
    for (let i = first; i < first + boxes.length; i++) counts[i]++;
  }
  const limit = faceTargetLaneLimit(source.clipFrameCount ?? sourceTimes.length);
  return tracks.map((track) => {
    const recoveredPrefix = recovered.get(track);
    return recoveredPrefix && reservePrefix(recoveredPrefix, counts, limit)
      ? { ...track, recoveredPrefix }
      : track;
  });
}

module.exports = { recoverFaceTrackStarts };
