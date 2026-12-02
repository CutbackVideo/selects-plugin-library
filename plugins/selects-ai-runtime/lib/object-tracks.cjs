'use strict';

const { overlap } = require('./yolox-decode.cjs');

/** A box continues the track of its class whose last box it overlaps this much. */
const MIN_OVERLAP = 0.3;
/** A track unseen for longer than this ends; a later box starts a new one. */
const MAX_GAP_SECONDS = 1;
/** A track seen on fewer samples than this is noise and is dropped. */
const MIN_SAMPLES = 3;

const union = boxes => ({
  xmin: Math.min(...boxes.map(b => b.xmin)), ymin: Math.min(...boxes.map(b => b.ymin)),
  xmax: Math.max(...boxes.map(b => b.xmax)), ymax: Math.max(...boxes.map(b => b.ymax)),
});

/**
 * Follow boxes through the samples of one request. A box at `startScore` or
 * above may begin a track; a weaker one only continues a track, so a person
 * who turns or blurs for a moment keeps the number. Best overlaps are paired
 * first and one box continues one track. Track numbers are local to the request.
 *
 * Returns the samples with `trackId` on every kept box (boxes of dropped tracks
 * and unmatched weak boxes are removed) and one summary row per track.
 */
function linkObjects(samples, { startScore, maxGapSeconds = MAX_GAP_SECONDS, minSamples = MIN_SAMPLES } = {}) {
  const tracks = [];
  let live = [];
  for (const sample of samples) {
    const time = sample.sourceTimeSeconds;
    live = live.filter(track => time - track.end <= maxGapSeconds);
    const pairs = [];
    for (const object of sample.objects) {
      for (const track of live) {
        if (track.class !== object.class) continue;
        const score = overlap(track.lastBox, object.box);
        if (score >= MIN_OVERLAP) pairs.push({ score, object, track });
      }
    }
    pairs.sort((a, b) => b.score - a.score);
    const taken = new Set(), continued = new Set();
    for (const { object, track } of pairs) {
      if (taken.has(object) || continued.has(track)) continue;
      taken.add(object); continued.add(track);
      track.members.push({ time, object });
      track.end = time; track.lastBox = object.box;
    }
    for (const object of sample.objects) {
      if (taken.has(object) || object.score < startScore) continue;
      const track = { class: object.class, start: time, end: time, firstBox: object.box, lastBox: object.box, members: [{ time, object }] };
      tracks.push(track); live.push(track);
    }
  }
  const kept = tracks.filter(track => track.members.length >= minSamples);
  const idOf = new Map();
  kept.forEach((track, index) => { for (const member of track.members) idOf.set(member.object, `o${index + 1}`); });
  return {
    samples: samples.map(sample => ({
      ...sample,
      objects: sample.objects.filter(object => idOf.has(object)).map(object => ({ ...object, trackId: idOf.get(object) })),
    })),
    tracks: kept.map((track, index) => {
      // The box nearest the middle of the track stands for it.
      const shown = track.members[Math.floor(track.members.length / 2)];
      return {
        trackId: `o${index + 1}`, class: track.class,
        start: track.start, end: track.end, t: shown.time,
        box: shown.object.box, envelope: union(track.members.map(m => m.object.box)),
        firstBox: track.firstBox, lastBox: track.lastBox,
        sampleCount: track.members.length,
        score: track.members.reduce((sum, m) => sum + m.object.score, 0) / track.members.length,
      };
    }),
  };
}

module.exports = { linkObjects, MIN_OVERLAP, MAX_GAP_SECONDS, MIN_SAMPLES };
