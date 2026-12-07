"use strict";

const { sameShotFaceLinks } = require("./same-shot-face-links.cjs");
const { confirmedPortraitHandoffs } = require("./face-portrait-handoffs.cjs");

const { returningFacePairs } = require("./returning-face-portraits.cjs");

function overlaps(left, right, allowance = 0) {
  let i = 0,
    j = 0;
  while (i < left.length && j < right.length) {
    const a = left[i],
      b = right[j];
    const aEnd = a.first + a.boxes.length, bEnd = b.first + b.boxes.length;
    if (Math.min(aEnd, bEnd) - Math.max(a.first, b.first) > allowance) return true;
    if (aEnd <= bEnd) i++;
    else j++;
  }
  return false;
}

// A later shot can supply a view linking two earlier, ambiguous groups. Require
// corroboration from different appearances on BOTH sides before joining groups.
function corroboration(left, right, similarity) {
  const pairs = [];
  let peak = 0;
  for (const a of left)
    for (const b of right) {
      let score = -1;
      for (const x of a)
        for (const y of b) score = Math.max(score, similarity(x, y));
      if (score >= 0.6) pairs.push({ a, b });
      peak = Math.max(peak, score);
    }
  if (
    peak >= 0.7 &&
    pairs.some((p) => pairs.some((q) => p.a !== q.a && p.b !== q.b))
  )
    return peak;
  return 0;
}

function reconcileFaceGroups(tracks, evidence, similarity, frame = {}) {
  const groups = new Map();
  tracks.forEach((track, i) => {
    if (!groups.has(track.person))
      groups.set(track.person, { members: [], samples: [] });
    const g = groups.get(track.person);
    g.members.push(track);
    const samples = evidence[i].embeddings.filter(Boolean);
    if (samples.length) g.samples.push(samples);
  });
  const candidates = [...groups.values()].filter((g) => g.samples.length >= 2);
  // Bound comparisons independently of the number of times a person reappears.
  for (const g of candidates)
    if (g.samples.length > 5) {
      g.samples = Array.from(
        { length: 5 },
        (_, i) => g.samples[Math.round((i * (g.samples.length - 1)) / 4)],
      );
    }
  const edges = [];
  for (let i = 0; i < candidates.length; i++)
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i],
        b = candidates[j];
      if (overlaps(a.members, b.members)) continue;
      const score = corroboration(a.samples, b.samples, similarity);
      if (score) edges.push({ a, b, score });
    }
  // Don't choose between visually similar groups that appeared together.
  const ambiguous = (g, other, score) =>
    edges.some((edge) => {
      const rival = edge.a === g ? edge.b : edge.b === g ? edge.a : null;
      return (
        rival &&
        rival !== other &&
        edge.score >= score - 0.07 &&
        overlaps(rival.members, other.members)
      );
    });
  const clear = edges.filter(
    ({ a, b, score }) => !ambiguous(a, b, score) && !ambiguous(b, a, score),
  );
  function canJoin(left, right, allowance) {
    const a = groups.get(left.person), b = groups.get(right.person);
    return a !== b && !overlaps(a.members, b.members, allowance);
  }
  function join(left, right, allowance) {
    if (!canJoin(left, right, allowance)) return;
    const a = groups.get(left.person), b = groups.get(right.person);
    const [keep, merge] =
      a.members[0].person < b.members[0].person ? [a, b] : [b, a];
    for (const track of merge.members) {
      track.person = keep.members[0].person;
      delete track.portrait;
      delete track.thumbnailFeature;
      delete track.portraitSignature;
    }
    keep.members = keep.members
      .concat(merge.members)
      .sort((a, b) => a.first - b.first);
  }
  for (const edge of clear.sort((a, b) => b.score - a.score)) {
    join(edge.a.members[0], edge.b.members[0], 0);
  }
  if (Number.isFinite(frame.fps) && frame.fps > 0) {
    const overlap = Math.max(1, Math.floor(0.1 * frame.fps));
    for (const edge of confirmedPortraitHandoffs(tracks, evidence, frame, overlap, similarity, canJoin)) {
      join(edge.before, edge.after, overlap);
    }
    if (frame.sourceTimes && frame.sameShotLinks) {
      // Short fragments may continue a verified return. They cannot initiate
      // an identity merge independently in an unrelated crowd.
      const returned = new Set();
      const links = sameShotFaceLinks(tracks, evidence, frame.sourceTimes, frame.shotStarts);
      for (const { before, after, overlap } of links) {
        const left = before.track;
        const right = after.track;
        const short = after.start.time - before.end.time <= 0.2;
        if (short && (!returned.has(left) || groups.get(right.person).members.length !== 1))
          continue;
        if (!canJoin(left, right, overlap)) continue;
        if (overlap) {
          const otherLeft = groups.get(left.person).members.filter(t => t !== left);
          const otherRight = groups.get(right.person).members.filter(t => t !== right);
          if (overlaps(otherLeft, [right]) || overlaps(otherRight, [left]) ||
              overlaps(otherLeft, otherRight)) continue;
        }
        join(left, right, overlap);
        returned.add(right);
        frame.sameShotLinks.set(left, right);
      }
    }
    for (const [left, right] of returningFacePairs(tracks, evidence, frame, similarity, canJoin)) {
      join(left, right, 0);
    }
  }
}
module.exports = { reconcileFaceGroups };
