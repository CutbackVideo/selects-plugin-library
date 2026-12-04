"use strict";

// A long close-up may produce a single uninterrupted appearance. Match two
// different source portraits on each side of a cut, even if each side has
// only one face track.
function independentMatches(left, right, similarity) {
  let peak = -1, bestLeft, bestRight;
  const pairs = [];
  for (const a of left) for (const b of right) {
    if (a.shot === b.shot) continue;
    const score = similarity(a.vector, b.vector);
    pairs.push({ a, b, score });
    if (score > peak) {
      peak = score;
      bestLeft = a;
      bestRight = b;
    }
  }
  let support = -1;
  for (const pair of pairs) {
    if (pair.a !== bestLeft && pair.b !== bestRight) support = Math.max(support, pair.score);
  }
  return { peak, support };
}

function returningFacePairs(tracks, evidence, frame, similarity, canJoin) {
  const { width, height, fps, shotStarts } = frame;
  if (!shotStarts?.length) return [];
  // Reserve cross-shot identity recovery for prominent faces at any resolution.
  const minCloseUpSize = Math.max(32, Math.min(width, height) / 8);
  const groups = new Map();
  for (const [i, track] of tracks.entries()) {
    if (track.boxes.length < Math.ceil(.4 * fps)) continue;
    const size = ([l, t, r, b]) => Math.min((r - l) * width, (b - t) * height);
    const extent = Math.max(size(track.boxes[0]), size(track.boxes.at(-1)));
    if (extent < minCloseUpSize) continue;
    const views = new Map();
    const { signatureTimes, embeddings } = evidence[i];
    const shot = shotStarts.findLast(start => start <= track.first) ?? 0;
    embeddings.forEach((vector, j) => {
      const time = signatureTimes[j];
      if (vector && Number.isFinite(time)) views.set(time, { vector, shot });
    });
    if (views.size < 2) continue;
    if (!groups.has(track.person)) groups.set(track.person, []);
    groups.get(track.person).push({ track, views, weight: extent * Math.sqrt(track.boxes.length) });
  }
  const candidates = [...groups.values()].map(group => {
    group.sort((a, b) => b.weight - a.weight);
    const views = new Map(group.slice(0, 3).flatMap(appearance => [...appearance.views]));
    return { track: group[0].track, weight: group[0].weight, views: [...views.values()] };
  }).sort((a, b) => b.weight - a.weight).slice(0, 128);

  const edges = [], neighbors = new Map();
  for (const row of candidates) neighbors.set(row, []);
  for (let i = 0; i < candidates.length; i++) {
    const a = candidates[i];
    for (const b of candidates.slice(i + 1)) {
      if (!canJoin(a.track, b.track, 0)) continue;
      const { peak, support } = independentMatches(a.views, b.views, similarity);
      if (peak < .50 || support < .43) continue;
      const score = Math.min(peak, support + .09);
      edges.push({ a, b, peak, support, score });
      neighbors.get(a).push({ other: b, score });
      neighbors.get(b).push({ other: a, score });
    }
  }
  const hasRival = (a, b, score) => neighbors.get(a).some(neighbor =>
    neighbor.other !== b && neighbor.score >= score - .075 &&
    !canJoin(neighbor.other.track, b.track, 0));
  return edges.filter(({ a, b, peak, support, score }) =>
    peak >= .64 && support >= .55 && !hasRival(a, b, score) && !hasRival(b, a, score))
    .sort((a, b) => b.score - a.score)
    .map(({ a, b }) => [a.track, b.track]);
}

module.exports = { returningFacePairs };
