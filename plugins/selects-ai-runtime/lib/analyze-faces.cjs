"use strict";
const {
  normalizeFaceSamples,
  groupFaceAppearances,
} = require("./face-appearances.cjs");
const { groupFacePortraits } = require("./group-face-portraits.cjs");
const { recoverClipFaceCoverage } = require("./recover-clip-face-coverage.cjs");
const { independentFaceCoverage } = require("./independent-face-coverage.cjs");
const { recoverUpperBodyGaps } = require("./recover-upper-body-gaps.cjs");
const { FACE_DETECTION_VERSION } = require("./clip-face-analysis.cjs");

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
// by a source frame; portrait grouping and motion recovery see one continuous clip.
async function analyzeFaces(
  input,
  {
    detect,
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
  const samples = [],
    supplemental = [],
    times = [];
  let width = 0,
    height = 0,
    model;
  for await (const { first, count, range, coverage } of prepareWindows(
    detectionWindows(input),
  )) {
    signal.throwIfAborted();
    const data = await detect(range, coverage);
    if (
      !data.samples.length ||
      (width &&
        (data.frameSize.width !== width || data.frameSize.height !== height))
    )
      throw Error("Inconsistent face detection window");
    ({ width, height } = data.frameSize);
    model = data.model;
    let cursor = 0;
    for (let f = 0; f < count; f++) {
      const time = start + (first + f) / fps;
      while (
        cursor + 1 < data.samples.length &&
        data.samples[cursor + 1].sourceTimeSeconds <= time + 1e-6
      )
        cursor++;
      const sample = data.samples[cursor];
      if (Math.abs(sample.sourceTimeSeconds - time) > 1.5 / fps) {
        // A VFR source keeps its preceding picture on screen until the next
        // PTS. Only extend a detection between consecutive decoded pictures.
        const next = data.samples[cursor + 1];
        const held = Number.isSafeInteger(sample.index) &&
          next?.index === sample.index + 1 &&
          sample.sourceTimeSeconds <= time && time < next.sourceTimeSeconds;
        if (!held) throw Error("Missing source frame in face analysis");
      }
      samples.push(sample.faces);
      supplemental.push(sample.coverage ?? []);
      times.push(sample.sourceTimeSeconds);
    }
    await progress(first + count);
  }
  const observations = normalizeFaceSamples(samples, width, height);
  const appearances = groupFaceAppearances(observations, times);
  const confirmsIdentity = await groupFacePortraits(
    readPictures,
    appearances,
    samples,
    width,
    height,
    signal,
    times,
    embed,
  );
  const source = {
    startSeconds: start,
    parallelTracking,
    fps,
    displayWidth: width,
    displayHeight: height,
  };
  const recovered = await recoverClipFaceCoverage(
    { appearances, observations, sourceTimes: times, source, confirmsIdentity },
    track,
    signal,
  );
  const coverage = independentFaceCoverage(supplemental, observations, times);
  const analysis = {
    detectorVersion: FACE_DETECTION_VERSION,
    detectorModel: model,
    fps,
    frames: frameCount,
    ...recovered,
    observedFaceBoxes: observations.map((row) => row.map(({ box }) => box)),
    ...(coverage.length && { independentCoverage: coverage }),
  };
  const gaps = await recoverUpperBodyGaps(
    analysis,
    times,
    observations,
    source,
    track,
    signal,
  );
  if (gaps.length) analysis.upperBodyGaps = gaps;
  require("./match-face-subjects.cjs").matchFaceSubjects(
    analysis.appearances,
    input.analysis.references ?? [],
  );
  return analysis;
}
module.exports = { analyzeFaces };
