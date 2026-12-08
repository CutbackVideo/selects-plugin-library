"use strict";

// The torso is short-term evidence within one shot. Do not retain pixels or
// use a neutral wall, an occluder, or an out-of-frame sample as an identity.
function torsoColor(box, width, height, channel, depth = 0) {
  const [l, t, r, b] = box,
    cx = (l + r) / 2,
    w = r - l,
    h = b - t;
  if (l < 0 || r > 1 || b + (1.4 + depth) * h >= 1) return;
  const median = (values) => values.sort((a, b) => a - b)[values.length >> 1];
  const sample = (offset) =>
    [0, 1, 2].map((c) => {
      const values = [];
      for (const x of [-0.34, 0, 0.34])
        for (const y of [0.45, 0.85, 1.25])
          values.push(
            channel(
              (cx + (x + offset) * w) * width,
              (b + (y + depth) * h) * height,
              c,
            ),
          );
      return median(values);
    });
  const inside = (offset) =>
    cx + (offset - 0.34) * w >= 0 && cx + (offset + 0.34) * w <= 1;
  const background = [-2.4, 2.4].filter(inside).map(sample);
  if (!background.length) return;
  // A profile can place the torso to either side of the face center.
  let best,
    contrast = 45;
  for (const offset of [0, -0.5, 0.5, -1, 1].filter(inside)) {
    const patch = sample(offset);
    const separation = Math.min(
      ...background.map((bg) => colorDistance(patch, bg)),
    );
    if (separation > contrast) {
      best = patch;
      contrast = separation;
    }
  }
  return best;
}
function colorDistance(a, b) {
  return Math.hypot(...a.map((v, i) => v - b[i]));
}

function edge(track, times, end) {
  const last = track.first + track.boxes.length - 1;
  const frame = end ? last : track.first,
    time = times[frame],
    points = [];
  let prior;
  for (
    let i = frame;
    i >= track.first && i <= last && Math.abs(times[i] - time) <= 0.48;
    i += end ? -1 : 1
  ) {
    if (times[i] === prior) continue;
    prior = times[i];
    const [l, t, r, b] = track.boxes[i - track.first];
    points.push([times[i] - time, (l + r) / 2, (t + b) / 2]);
  }
  if (points.length < 3) return;
  const mean = points.reduce((s, p) => s + p[0], 0) / points.length;
  const variance = points.reduce((s, p) => s + (p[0] - mean) ** 2, 0);
  if (!variance) return;
  const velocity = [1, 2].map(
    (axis) =>
      points.reduce((s, p) => s + (p[0] - mean) * p[axis], 0) / variance,
  );
  const [l, t, r, b] = track.boxes[frame - track.first];
  return {
    time,
    frame,
    x: (l + r) / 2,
    y: (t + b) / 2,
    w: r - l,
    h: b - t,
    velocity,
    span: Math.abs(points.at(-1)[0]),
  };
}
function compatibleMotion(a, b) {
  const dt = b.time - a.time,
    w = (a.w + b.w) / 2,
    h = (a.h + b.h) / 2;
  if (
    Math.min(a.w, b.w) / Math.max(a.w, b.w) < 0.65 ||
    Math.min(a.h, b.h) / Math.max(a.h, b.h) < 0.65
  )
    return false;
  const vx = (b.x - a.x) / w,
    vy = (b.y - a.y) / h;
  const miss = (e) =>
    Math.hypot(vx - (e.velocity[0] * dt) / w, vy - (e.velocity[1] * dt) / h);
  if (dt > 0.2 && (Math.min(a.span, b.span) < 0.28 || Math.hypot(vx, vy) < 1))
    return false;
  return Math.max(miss(a), miss(b)) < (dt > 0.2 ? 1.25 : 0.85);
}
function similarChestColor(a, b) {
  // An additive brightness change preserves channel differences under shadow.
  const delta = a.map((value, i) => value - b[i]);
  const brightness = (delta[0] + delta[1] + delta[2]) / 3;
  return (
    Math.abs(brightness) <= 32 &&
    Math.hypot(...delta.map((v) => v - brightness)) <= 22
  );
}
function colorAgreement(a, b, matches = (p, q) => colorDistance(p, q) <= 40) {
  if (a.length < 2 || b.length < 2) return false;
  const supported = (x, y) =>
    x.filter((p) => y.some((q) => matches(p, q))).length >=
    Math.max(2, Math.ceil(x.length * 0.6));
  return supported(a, b) && supported(b, a);
}

function bestFaceMatch(left, right) {
  let best = -1;
  for (const a of left)
    for (const b of right) {
      let score = 0;
      for (let i = 0; i < a.length; i++) score += a[i] * b[i];
      best = Math.max(best, score);
    }
  return best;
}

// A different tracked head along the predicted path makes a hidden return
// ambiguous. Only index frames inside actual long-gap proposals.
function uncontestedLinks(pairs, tracks, times) {
  const occupied = new Map();
  for (const { before, after } of pairs) {
    if (after.start.time - before.end.time <= 0.2) continue;
    for (let f = before.end.frame; f <= after.start.frame; f++) {
      if (!occupied.has(f)) occupied.set(f, []);
    }
  }
  if (!occupied.size) return pairs;
  for (const track of tracks)
    track.boxes.forEach((box, i) =>
      occupied.get(track.first + i)?.push({ track, box }),
    );
  return pairs.filter(({ before, after }) => {
    const a = before.end,
      b = after.start;
    if (b.time - a.time <= 0.2) return true;
    for (let f = a.frame; f <= b.frame; f++) {
      const t = (times[f] - a.time) / (b.time - a.time);
      const x = a.x + (b.x - a.x) * t,
        y = a.y + (b.y - a.y) * t;
      for (const {
        track,
        box: [l, top, r, bottom],
      } of occupied.get(f)) {
        if (track === before.track || track === after.track) continue;
        if (
          Math.abs((l + r) / 2 - x) < (r - l + a.w) / 2 &&
          Math.abs((top + bottom) / 2 - y) < (bottom - top + a.h) / 2
        )
          return false;
      }
    }
    return true;
  });
}
// Competing geometrically plausible endpoints make the link ambiguous even
// when they wear similar clothing. A gap owns no boxes of its own.
function sameShotFaceLinks(tracks, evidence, times, shotStarts) {
  function shotAt(frame) {
    let low = 0,
      high = shotStarts?.length ?? 0;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (shotStarts[mid] <= frame) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  const rows = tracks.map((track, i) => {
    const ev = evidence[i];
    function distinct(samples) {
      const byTime = new Map();
      samples?.forEach((value, j) => {
        if (value) byTime.set(ev.signatureTimes[j], value);
      });
      return [...byTime.values()];
    }
    return {
      track,
      shot: shotAt(track.first),
      features: distinct(ev.embeddings),
      start: edge(track, times, false),
      end: edge(track, times, true),
      colors: distinct(ev.torsos),
      chest: distinct(ev.chests),
    };
  });
  const starts = rows
    .filter((r) => r.start)
    .sort((a, b) => a.start.frame - b.start.frame);
  const ends = rows
    .filter((r) => r.end)
    .sort((a, b) => a.end.frame - b.end.frame);
  const outgoing = new Map(),
    incoming = new Map(),
    longOut = new Map(),
    longIn = new Map(),
    pairs = [];
  function nearest(map, key, distance) {
    const entry = map.get(key);
    if (!entry || distance < entry.distance)
      map.set(key, { distance, count: 1 });
    else if (entry.distance === distance) entry.count++;
  }
  let cursor = 0;
  for (const before of ends) {
    const a = before.end;
    while (cursor < starts.length && starts[cursor].start.frame < a.frame)
      cursor++;
    for (let i = cursor; i < starts.length; i++) {
      const after = starts[i],
        b = after.start;
      if (b.time - a.time > 1.6) break;
      if (
        after === before ||
        before.track.person === after.track.person ||
        before.shot !== after.shot ||
        !compatibleMotion(a, b)
      )
        continue;
      // One simultaneous endpoint can be two detector boxes on one profile.
      // Never use this allowance for two tracks which coexist beyond that picture.
      nearest(outgoing, before, b.frame - a.frame);
      nearest(incoming, after, b.frame - a.frame);
      if (b.time - a.time > 0.2) {
        longOut.set(before, (longOut.get(before) ?? 0) + 1);
        longIn.set(after, (longIn.get(after) ?? 0) + 1);
      }
      const faceMatch = bestFaceMatch(before.features, after.features);
      // With usable portraits on both sides, clothing cannot override a weak
      // face match. Multiple independent portraits use the normal group cutoff.
      const samples = Math.min(before.features.length, after.features.length);
      if (samples && faceMatch < (samples >= 2 ? 0.5 : 0.4)) continue;
      // In profile the neck sample may fall on the background. Use a lower
      // chest sample under changing light only with independent face support.
      if (
        colorAgreement(before.colors, after.colors) ||
        (faceMatch >= 0.4 &&
          colorAgreement(before.chest, after.chest, similarChestColor))
      )
        pairs.push({ before, after, overlap: Number(a.frame === b.frame) });
    }
  }
  const unique = pairs.filter(
    (p) =>
      (p.after.start.time - p.before.end.time <= 0.2 ||
        (longOut.get(p.before) === 1 && longIn.get(p.after) === 1)) &&
      [outgoing.get(p.before), incoming.get(p.after)].every(
        (entry) =>
          entry.count === 1 &&
          entry.distance === p.after.start.frame - p.before.end.frame,
      ),
  );
  return uncontestedLinks(unique, tracks, times);
}
module.exports = { torsoColor, sameShotFaceLinks };
