"use strict";

function overlaps(left, right) {
  let i = 0,
    j = 0;
  while (i < left.length && j < right.length) {
    const a = left[i],
      b = right[j];
    if (a.first + a.boxes.length <= b.first) i++;
    else if (b.first + b.boxes.length <= a.first) j++;
    else return true;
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

function reconcileFaceGroups(tracks, evidence, similarity) {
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
  for (const edge of clear.sort((a, b) => b.score - a.score)) {
    const a = groups.get(edge.a.members[0].person),
      b = groups.get(edge.b.members[0].person);
    if (a === b || overlaps(a.members, b.members)) continue;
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
}
module.exports = { reconcileFaceGroups };
