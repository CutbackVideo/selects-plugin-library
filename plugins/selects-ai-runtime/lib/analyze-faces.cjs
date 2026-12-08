"use strict";
const { normalizeFaceSamples } = require("./face-appearances.cjs");
const { analyzeFaceShots } = require("./analyze-face-shots.cjs");

function* detectionWindows(input) {
  const { fps, frameCount } = input.analysis;
  const start = input.sourceRange.startSeconds;
  const window = Math.max(1, Math.floor(fps * 5));
  for (let first = 0; first < frameCount; first += window) {
    const count = Math.min(window, frameCount - first);
    const range = {
      startSeconds: Math.max(0, start + (first - 1) / fps),
      endSeconds: Math.min(
        input.sourceRange.endSeconds,
        start + (first + count) / fps,
      ),
    };
    yield { first, count, range };
  }
}

// A clip is sampled on the editing frame clock. Detection windows may overlap
// by a source frame. The editing clock owns both observation and shot indices.
async function analyzeFaces(
  input,
  {
    detect,
    detectionPages,
    prepareWindows = (windows) => windows,
    pictureAt,
    embed,
    readPictures = async function* (frames) {
      for (const frame of frames) {
        signal.throwIfAborted();
        yield [frame, await pictureAt(frame)];
      }
    },
    track,
    parallelTracking = false,
    shotStarts = [],
    progress,
    signal,
  },
) {
  const { fps, frameCount } = input.analysis;
  if (
    !Number.isFinite(fps) ||
    fps <= 0 ||
    fps > 1000 ||
    !Number.isInteger(frameCount) ||
    frameCount < 1 ||
    frameCount > 1000000
  )
    throw Error("Invalid face analysis range");
  const start = input.sourceRange.startSeconds;
  const observations = [], samples = [],
    supplemental = [],
    times = [];
  let previousWindowEnd;
  let width = 0,
    height = 0,
    model;
  for await (const { first, count, range, coverage } of prepareWindows(
    detectionWindows(input),
  )) {
    signal.throwIfAborted();
    // With VFR, the picture still displayed at the new window's first tick
    // may precede its nominal one-tick overlap. Decode from that known PTS.
    const data = await detect(previousWindowEnd && previousWindowEnd.sourceTimeSeconds < range.startSeconds
      ? { ...range, startSeconds: Math.max(0, previousWindowEnd.sourceTimeSeconds - 1e-6) }
      : range, coverage);
    if (
      !data.samples.length ||
      (width &&
        (data.frameSize.width !== width || data.frameSize.height !== height))
    )
      throw Error("Inconsistent face detection window");
    ({ width, height } = data.frameSize);
    model = data.model;
    const rows = [], coverageRows = [];
    let cursor = 0;
    for (let f = 0; f < count; f++) {
      const time = start + (first + f) / fps;
      while (
        cursor + 1 < data.samples.length &&
        data.samples[cursor + 1].sourceTimeSeconds <= time + 1e-6
      )
        cursor++;
      const decoded = data.samples[cursor];
      const sample = decoded.sourceTimeSeconds === previousWindowEnd?.sourceTimeSeconds
        ? previousWindowEnd : decoded;
      if (Math.abs(sample.sourceTimeSeconds - time) > 1.5 / fps) {
        // A VFR source keeps its preceding picture on screen until the next
        // PTS. Only extend a detection between consecutive decoded pictures.
        const next = data.samples[cursor + 1];
        const held = Number.isSafeInteger(decoded.index) &&
          next?.index === decoded.index + 1 &&
          sample.sourceTimeSeconds <= time && time < next.sourceTimeSeconds;
        const heldAtEnd = !next && sample.sourceTimeSeconds === data.lastPicture?.time &&
          sample.sourceTimeSeconds <= time && time < data.lastPicture.end;
        if (!held && !heldAtEnd) throw Error("Missing source frame in face analysis");
      }
      rows.push(sample.faces);
      coverageRows.push(sample.coverage ?? []);
      times.push(sample.sourceTimeSeconds);
    }
    previousWindowEnd = data.samples[data.samples.length - 1];
    if (detectionPages) await detectionPages.write(first, rows, coverageRows);
    else {
      for (const row of normalizeFaceSamples(rows, width, height)) observations.push(row);
      for (const row of rows) samples.push(row);
      for (const row of coverageRows) supplemental.push(row);
    }
    await progress(first + count);
  }
  return analyzeFaceShots(input, {
    detectionPages, samples: detectionPages ?? samples, observations, supplemental, times, width, height, model, starts: shotStarts,
  }, { readPictures, embed, track, parallelTracking, signal });
}
module.exports = { analyzeFaces };
