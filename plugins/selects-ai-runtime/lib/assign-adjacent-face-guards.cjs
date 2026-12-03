"use strict";
const { trackFaceMotion } = require("./face-motion-track.cjs");
const { faceBoxOverlap } = require("./face-appearances.cjs");
async function confirmClaim(
  { frame, anchorFrame, box, anchor },
  source,
  trackRegion,
  signal,
) {
  const check = async (seed, target) => {
    const track = await trackFaceMotion(
      source,
      seed,
      target.frame,
      trackRegion,
      signal,
    );
    return (
      track?.isComplete(false) &&
      faceBoxOverlap(track.boxAt(1), target.box) >= 0.72
    );
  };
  const from = { frame: anchorFrame, box: anchor };
  const to = { frame, box };
  return (await check(from, to)) && (await check(to, from));
}
// A direct detection may fall out of a card for one frame. Give it back to
// that card only when the adjacent positions and both motion checks agree.
async function assignAdjacentFaceGuards(
  appearances,
  guards,
  observed,
  sourceTimes,
  source,
  trackRegion,
  signal,
) {
  const direct = new Set(observed.flatMap(({ boxes }) => boxes));
  const guardFrames = sourceTimes.map(() => []);
  const appearancesByFrame = sourceTimes.map(() => []);
  for (const { first, boxes } of guards)
    boxes.forEach((box, i) => {
      if (direct.has(box)) guardFrames[first + i].push(box);
    });
  for (const { first, boxes } of appearances)
    boxes.forEach((box, i) => appearancesByFrame[first + i].push(box));
  const candidates = new Map();
  for (const { first, boxes, person } of appearances) {
    if (boxes.length < 3) continue;
    const end = first + boxes.length - 1;
    for (const [anchorFrame, frame] of [
      [first, first - 1],
      [end, end + 1],
    ]) {
      if (
        !guardFrames[frame]?.length ||
        Math.abs(sourceTimes[frame] - sourceTimes[anchorFrame]) > 0.08 ||
        sourceTimes[frame] === sourceTimes[anchorFrame]
      )
        continue;
      const anchor = boxes[anchorFrame - first];
      const matches = guardFrames[frame].filter(
        (box) => faceBoxOverlap(box, anchor) >= 0.85,
      );
      if (matches.length !== 1) continue;
      const [box] = matches;
      if (
        appearancesByFrame[frame].some(
          (other) => faceBoxOverlap(box, other) >= 0.2,
        )
      )
        continue;
      const claim = { frame, anchorFrame, box, anchor, person };
      const claims = candidates.get(box);
      if (claims) claims.push(claim);
      else candidates.set(box, [claim]);
    }
  }
  const assigned = [];
  const covered = new Set();
  // Check the closest matches first if a crowded clip produces many edges.
  const claims = [...candidates.values()]
    .filter(({ length }) => length === 1)
    .map(([claim]) => claim)
    .sort(
      (a, b) =>
        faceBoxOverlap(b.box, b.anchor) - faceBoxOverlap(a.box, a.anchor),
    )
    .slice(0, 24);
  for (const claim of claims) {
    signal.throwIfAborted();
    try {
      if (await confirmClaim(claim, source, trackRegion, signal)) {
        covered.add(claim.box);
        assigned.push({
          first: claim.frame,
          boxes: [claim.box],
          person: claim.person,
        });
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  if (!assigned.length) return { appearances, guards };
  const unassigned = [];
  for (const span of guards) {
    let run;
    span.boxes.forEach((box, i) => {
      if (covered.has(box)) {
        run = undefined;
        return;
      }
      if (!run) {
        run = { first: span.first + i, boxes: [] };
        unassigned.push(run);
      }
      run.boxes.push(box);
    });
  }
  return { appearances: [...appearances, ...assigned], guards: unassigned };
}

module.exports = { assignAdjacentFaceGuards };
