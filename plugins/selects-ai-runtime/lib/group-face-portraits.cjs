"use strict";
// Compare the inner face in a coordinate system fixed to the eyes. Centering and
// normalizing luminance reduces the effect of different exposure between shots.
function similarity(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
async function collectPortraitEvidence(
  readPictures,
  tracks,
  samples,
  width,
  height,
  signal,
  sourceTimes,
  embed,
) {
  const requests = new Map();
  const evidence = tracks.map(() => ({
    torsos: [],
    chests: [],
    signatures: [],
    embeddings: [],
    signatureTimes: [],
    portrait: undefined,
    bestRank: Infinity,
  }));
  tracks.forEach((track, trackIndex) => {
    const indices = [
      ...new Set([
        Math.floor(track.boxes.length / 2),
        0,
        Math.floor(track.boxes.length / 4),
        Math.floor((3 * track.boxes.length) / 4),
        track.boxes.length - 1,
      ]),
    ];
    indices.forEach((index, rank) => {
      const frame = track.first + index;
      const request = { track: trackIndex, box: track.boxes[index], rank };
      const pending = requests.get(frame);
      if (pending) pending.push(request);
      else requests.set(frame, [request]);
    });
  });
  // A crowded frame may be the source of many cards. Decode it once and keep
  // the per-track sample priority when choosing portraits and grouping faces.
  for await (const [frame, picture] of readPictures([...requests.keys()])) {
    signal.throwIfAborted();
    if (!picture) continue;
    const faces = Array.isArray(samples) ? samples[frame] : await samples.at(frame);
    for (const { track, box, rank } of requests.get(frame)) {
      const [x, y] = box;
      const face = faces.find(
        (f) => f.box.xmin / width === x && f.box.ymin / height === y,
      );
      const record = evidence[track];
      if (face && !face.interpolated) {
        record.torsos[rank] = picture.torsoColor?.(box);
        record.chests[rank] = picture.torsoColor?.(box, 0.65);
      }
      record.signatures[rank] = face && picture.signature(face);
      if (face)
        record.embeddings[rank] = await embed(picture.alignedFace(face));
      record.signatureTimes[rank] = sourceTimes[frame];
      if (rank < record.bestRank) {
        record.portrait = await picture.portrait(box);
        record.bestRank = rank;
      }
    }
  }
  return evidence;
}
async function groupFacePortraits(
  readPictures,
  tracks,
  samples,
  width,
  height,
  signal,
  sourceTimes,
  embed,
  fps,
  shotStarts,
  sameShotLinks,
) {
  const evidence = await collectPortraitEvidence(
    readPictures,
    tracks,
    samples,
    width,
    height,
    signal,
    sourceTimes,
    embed,
  );
  const groups = [];
  for (const [index, track] of tracks.entries()) {
    signal.throwIfAborted();
    const sample = evidence[index];
    const signatures = sample.signatures.filter((item) => item !== undefined);
    const features = sample.embeddings.filter(Boolean);
    // Keep the two strongest distinct groups, including ties for the
    // ambiguity test. Frame overlap always excludes a candidate.
    let group;
    let bestScore = -1;
    let runnerUpScore = -1;
    for (const candidate of groups) {
      if (candidate.lastFrame >= track.first) continue;
      let score = -1;
      for (const a of candidate.features)
        for (const b of features) score = Math.max(score, similarity(a, b));
      if (score > bestScore) {
        runnerUpScore = bestScore;
        bestScore = score;
        group = candidate;
      } else if (score > runnerUpScore) {
        runnerUpScore = score;
      }
    }
    if (bestScore < 0.5 || bestScore - runnerUpScore < 0.07) group = undefined;
    if (!group) {
      group = { person: groups.length, lastFrame: 0, features };
      groups.push(group);
      track.portrait = sample.portrait?.image;
      track.thumbnailFeature = sample.portrait?.feature;
      if (signatures[0])
        track.portraitSignature = btoa(
          String.fromCharCode(
            ...signatures[0].map((v) => 128 + Math.round(127 * v)),
          ),
        );
    } else {
      group.features = [...group.features.slice(0, 5), ...features];
    }
    track.person = group.person;
    group.lastFrame = track.first + track.boxes.length - 1;
  }
  require("./reconcile-face-groups.cjs").reconcileFaceGroups(
    tracks,
    evidence,
    similarity,
    { fps, width, height, shotStarts, sourceTimes, sameShotLinks },
  );
  const byTrack = new Map(
    tracks.map((track, index) => [track, evidence[index]]),
  );
  const distinctSignatures = (track) => {
    const record = byTrack.get(track);
    const distinct = new Map();
    record?.signatures.forEach((value, index) => {
      if (value) distinct.set(record.signatureTimes[index], value);
    });
    return [...distinct.values()];
  };
  const supported = (source, target) =>
    source.filter((a) => target.some((b) => similarity(a, b) >= 0.88)).length >=
    2;
  const confirm = (before, after) => {
    const a = distinctSignatures(before);
    const b = distinctSignatures(after);
    return supported(a, b) && supported(b, a);
  };
  return confirm;
}

module.exports = { groupFacePortraits };
