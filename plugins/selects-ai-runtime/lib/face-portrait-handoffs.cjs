"use strict";

// A broadcast transition may briefly show both the inset and the new close-up.
// Use separate source pictures on both sides of that transition.
function portraitAgreement(left, right, similarity) {
  const leftBest = left.map(() => -1);
  const rightBest = right.map(() => -1);
  for (let i = 0; i < left.length; i++) {
    for (let j = 0; j < right.length; j++) {
      const score = similarity(left[i], right[j]);
      leftBest[i] = Math.max(leftBest[i], score);
      rightBest[j] = Math.max(rightBest[j], score);
    }
  }
  leftBest.sort((a, b) => b - a);
  rightBest.sort((a, b) => b - a);
  return { peak: leftBest[0], support: Math.min(leftBest[1], rightBest[1]) };
}

function confirmedPortraitHandoffs(tracks, evidence, frame, overlap, similarity, canJoin) {
  const { fps, width, height } = frame;
  const gap = Math.ceil(0.45 * fps);
  const large = ([left, top, right, bottom]) =>
    Math.min((right - left) * width, (bottom - top) * height) >= 32;
  const rows = [];
  tracks.forEach((track, i) => {
    if (track.boxes.length < 0.4 * fps) return;
    const { embeddings, signatureTimes } = evidence[i];
    const samples = new Map();
    embeddings.forEach((vector, k) => {
      if (vector && Number.isFinite(signatureTimes[k])) samples.set(signatureTimes[k], vector);
    });
    if (samples.size >= 2) rows.push({
      track, first: track.first, last: track.first + track.boxes.length - 1,
      vectors: [...samples.values()],
    });
  });
  const byEnd = rows.filter(row => large(row.track.boxes.at(-1))).sort((a, b) => a.last - b.last);
  const byStart = rows.filter(row => large(row.track.boxes[0])).sort((a, b) => a.first - b.first);
  const edges = [];
  const neighbors = new Map();
  let first = 0;
  for (const after of byStart) {
    while (first < byEnd.length && byEnd[first].last < after.first - gap - 1) first++;
    for (let i = first; i < byEnd.length && byEnd[i].last < after.first + overlap; i++) {
      const before = byEnd[i];
      const a = before.track.person;
      const b = after.track.person;
      if (a === b || !canJoin(before.track, after.track, overlap)) continue;
      const { peak, support } = portraitAgreement(before.vectors, after.vectors, similarity);
      if (peak < 0.56) continue;
      const edge = { before: before.track, after: after.track, time: after.first, a, b, peak, support };
      edges.push(edge);
      for (const id of [a, b]) {
        if (!neighbors.has(id)) neighbors.set(id, []);
        neighbors.get(id).push(edge);
      }
    }
  }
  const samePair = (first, second) =>
    (first.a === second.a && first.b === second.b) ||
    (first.a === second.b && first.b === second.a);
  const clear = edges.filter(edge => {
    if (edge.peak < 0.78 || edge.support < 0.69) return false;
    // The same speaker can move on to a third shot later. Only a rival at
    // this transition competes with the current match.
    return [edge.a, edge.b].every(id => !neighbors.get(id).some(other =>
      !samePair(edge, other) &&
      Math.abs(other.time - edge.time) <= gap + overlap && other.support >= edge.support - 0.07));
  });
  return clear.sort((a, b) => b.support - a.support);
}

module.exports = { confirmedPortraitHandoffs };
