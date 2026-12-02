function alignedThumbnailScore(a, b) {
  let best = a.reduce((sum, x, i) => sum + x * b[i], 0);
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      let aa = 0,
        bb = 0,
        ab = 0,
        sa = 0,
        sb = 0;
      for (let y = 2; y < 14; y++)
        for (let x = 2; x < 14; x++) {
          const u = a[y * 16 + x],
            v = b[(y + dy) * 16 + x + dx];
          aa += u * u;
          bb += v * v;
          ab += u * v;
          sa += u;
          sb += v;
        }
      const norm = Math.sqrt((aa - (sa * sa) / 144) * (bb - (sb * sb) / 144));
      if (norm > 0) best = Math.max(best, (ab - (sa * sb) / 144) / norm);
    }
  return best;
}

function vector(encoded, offset) {
  if (!encoded) return;
  const values = Float32Array.from(
    atob(encoded),
    (ch) => ch.charCodeAt(0) - offset,
  );
  const mean =
    offset === 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const centered = values.map((x) => x - mean),
    norm = Math.hypot(...centered);
  if (norm > 0) return centered.map((x) => x / norm);
}
function evidence(ref) {
  return {
    key: ref.subjectKey,
    pixels: vector(ref.thumbnailFeature, 0),
    signature: vector(ref.portraitSignature, 128),
  };
}
function score(a, b) {
  return Math.max(
    a.pixels && b.pixels ? alignedThumbnailScore(a.pixels, b.pixels) : -1,
    a.signature && b.signature
      ? a.signature.reduce((sum, n, i) => sum + n * b.signature[i], 0)
      : -1,
  );
}
function matchFaceSubjects(appearances, references) {
  const people = new Map();
  for (const face of appearances)
    if (!people.has(face.person)) people.set(face.person, face);
  const known = references.map(evidence);
  const candidates = Array.from(people.values(), (face) => {
    const scores = new Map(),
      current = evidence(face);
    for (const prior of known)
      scores.set(
        prior.key,
        Math.max(scores.get(prior.key) ?? -1, score(current, prior)),
      );
    return {
      face,
      scores,
      ranked: [...scores.entries()].sort((a, b) => b[1] - a[1]),
    };
  });
  for (const candidate of candidates) {
    const best = candidate.ranked[0];
    const confirmed =
      best &&
      best[1] >= 0.93 &&
      best[1] - (candidate.ranked[1]?.[1] ?? -1) >= 0.07 &&
      !candidates.some(
        (other) =>
          other !== candidate &&
          (other.scores.get(best[0]) ?? -1) > best[1] - 0.07,
      );
    candidate.face.subjectKey = confirmed ? best[0] : crypto.randomUUID();
  }
  for (const face of appearances)
    face.subjectKey = people.get(face.person).subjectKey;
}
module.exports = { matchFaceSubjects };
