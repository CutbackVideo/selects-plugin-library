"use strict";
const path = require("node:path");
const { createInterface } = require("node:readline");
const { startTool } = require("./process.cjs");
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");
const { decodeFrames } = require("./video.cjs");
const { faceParameters, sampleSelector } = require("./face-sampling.cjs");

const { facePatch, previousFaceBoxes } = require("./measured-face-motion.cjs");

const { measureMissingFaces, detectFaceInCrop, side } = require("./face-gap-crop.cjs");

function scaleFace(row, width, height) {
  if (!Array.isArray(row) || row.length !== 16 || !row.every(Number.isFinite)) {
    throw Error("Invalid face measurement");
  }
  const [x, y, w, h] = row;
  const clip = v => Math.max(0, Math.min(v, 1));
  const box = [clip(x), clip(y), clip(x + w), clip(y + h)];
  if (box[0] >= box[2] || box[1] >= box[3]) return;
  return {
    box, score: row[14], coverageOnly: row[15] === 1,
    landmarks: [4, 6, 8, 10, 12].map(i => ({ x: row[i] * width, y: row[i + 1] * height })),
  };
}

function displayFace(face, width, height) {
  const [l, t, r, b] = face.box;
  return {
    box: { xmin: l * width, ymin: t * height, xmax: r * width, ymax: b * height },
    score: face.score, landmarks: face.landmarks, ...(face.coverageOnly && { coverageOnly: true }),
  };
}

// Associate only mutually strongest overlapping observations of the same kind.
function interpolateFaces(left, right, weight) {
  const matches = left.map(() => ({ index: -1, score: .26 }));
  const reverse = right.map(() => ({ index: -1, score: .26 }));
  for (let i = 0; i < left.length; i++) for (let j = 0; j < right.length; j++) {
    if (left[i].coverageOnly !== right[j].coverageOnly) continue;
    const score = faceBoxOverlap(left[i].box, right[j].box);
    if (score > matches[i].score) matches[i] = { index: j, score };
    if (score > reverse[j].score) reverse[j] = { index: i, score };
  }
  const mix = (a, b) => a + (b - a) * weight;
  return left.flatMap((a, i) => {
    const j = matches[i].index;
    if (j < 0 || reverse[j].index !== i) return [];
    const b = right[j];
    return [{
      box: a.box.map((v, k) => mix(v, b.box[k])),
      score: mix(a.score, b.score), coverageOnly: a.coverageOnly,
      landmarks: a.landmarks.map((p, k) => ({ x: mix(p.x, b.landmarks[k].x), y: mix(p.y, b.landmarks[k].y) })),
    }];
  });
}

function openWorker(size, model, signal, withPatches = true) {
  const exe = path.join(__dirname, "../native/bin/selects-nanotrack" + (process.platform === "win32" ? ".exe" : ""));
  const worker = startTool(exe, ["--detect-faces", size.width, size.height, model.length].map(String), { signal, stdin: true });
  const { stdin, stdout } = worker.child;
  stdin.on("error", () => {});
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  const write = data => new Promise((resolve, reject) => stdin.write(data, e => e ? reject(e) : resolve()));
  const ready = write(model);
  ready.catch(() => {});
  return {
    async detect(rgb, width, height) {
      await ready;
      await write(rgb);
      const { done, value } = await lines.next();
      if (done) {
        await worker.completed;
        throw Error("Missing face measurement");
      }
      const measured = JSON.parse(value).map(row => scaleFace(row, width, height)).filter(Boolean);
      const primary = measured.filter(face => !face.coverageOnly);
      if (withPatches) for (const face of primary) face.patch = facePatch(rgb, size.width, size.height, face.box);
      return primary.concat(measured.filter(face => face.coverageOnly &&
        !primary.some(other => faceBoxOverlap(other.box, face.box) > .37)));
    },
    async close() {
      stdin.destroy();
      worker.child.kill();
      await worker.completed.catch(() => {});
    },
  };
}

// Keep the requested sample clock. Measure the ends of a short span and
// measure its middle too when two real detections disagree about the faces.
function adaptiveSamples(detect, display, cutBetween, detectCrop) {
  const samples = [];
  const interior = [];
  let previous, older;

  async function measure(picture) {
    const { sample, rgb } = picture;
    const faces = await detect(rgb);
    sample.faces = faces.map(display);
    picture.faces = faces;
    picture.time = sample.sourceTimeSeconds;
    return picture;
  }

  async function fill(left, right, pictures) {
    if (!pictures.length) return;
    const duration = right.time - left.time;
    const associations = interpolateFaces(left.faces, right.faces, 0.5);
    // In a crowd a one-to-one match at both ends can still hide a person
    // entering between samples. Measure those pictures, as well as any gap
    // where interpolation would drop an observation or cross a shot change.
    if (duration <= 0 || duration > 0.251 || cutBetween(left.time, right.time) ||
        Math.max(left.faces.length, right.faces.length) >= 3 ||
        associations.length !== left.faces.length || associations.length !== right.faces.length) {
      for (const picture of pictures) await measure(picture);
      return;
    }
    for (const { sample } of pictures) {
      const weight = (sample.sourceTimeSeconds - left.time) / duration;
      sample.faces = interpolateFaces(left.faces, right.faces, weight).map(face => ({ ...display(face), interpolated: true }));
    }
  }

  async function consume({ index, sourceTimeSeconds, rgb }, terminal) {
    const sample = { index, sourceTimeSeconds, faces: [] };
    samples.push(sample);
    const picture = { sample, rgb };
    const crossesCut = previous && cutBetween(previous.time, sourceTimeSeconds);
    // At most five interior RGB pictures, including on irregular source clocks.
    if (previous && !terminal && !crossesCut && interior.length < 5 &&
        sourceTimeSeconds - previous.time < 0.124) {
      interior.push(picture);
      return;
    }
    const current = await measure(picture);
    if (previous && interior.length) {
      const associated = crossesCut ? [] : interpolateFaces(previous.faces, current.faces, 0.5);
      if (crossesCut || associated.length !== previous.faces.length || associated.length !== current.faces.length) {
        const middle = Math.floor(interior.length / 2);
        const midpoint = await measure(interior[middle]);
        await fill(previous, midpoint, interior.slice(0, middle));
        await fill(midpoint, current, interior.slice(middle + 1));
      } else {
        await fill(previous, current, interior);
      }
    }
    if (previous) {
      let before = previous;
      for (const after of [...interior, picture]) {
        if (older && detectCrop && after.sample.sourceTimeSeconds - older.sample.sourceTimeSeconds <= .12 &&
            !cutBetween(older.sample.sourceTimeSeconds, after.sample.sourceTimeSeconds)) {
          const added = await measureMissingFaces(older, before, after, detectCrop);
          for (const face of added) {
            before.faces.push(face);
            before.sample.faces.push(display(face));
          }
        }
        if (before.faces && after.faces &&
            after.sample.sourceTimeSeconds - before.sample.sourceTimeSeconds <= 0.15 &&
            !cutBetween(before.sample.sourceTimeSeconds, after.sample.sourceTimeSeconds)) {
          const hints = previousFaceBoxes(before.faces.filter(f => !f.coverageOnly), after.faces.filter(f => !f.coverageOnly));
          after.faces.forEach((face, i) => {
            const priorBox = hints.get(face);
            if (priorBox) Object.assign(after.sample.faces[i], { priorBox, priorTime: before.sample.sourceTimeSeconds });
          });
        }
        older = before;
        before = after;
      }
    }
    interior.length = 0;
    previous = current;
  }
  return { samples, consume };
}

function nativeFaceWindows(input, config, shots, signal) {
  let worker, cropWorker, size, unavailable = false, cropUnavailable = false;
  async function closeWorkers() {
    await Promise.all([worker?.close(), cropWorker?.close()]);
  }
  const frameOf = time => Math.ceil((time - input.sourceRange.startSeconds - 1e-6) * input.analysis.fps);
  function cutBetween(from, to) {
    // The lookahead can place a cut two source pictures before the last observed one.
    const a = frameOf(from), b = frameOf(to), cuts = shots.starts;
    let i = cuts.length;
    while (i && cuts[i - 1] > b) i--;
    return i > 0 && cuts[i - 1] > a;
  }
  async function measure(request, video, model) {
    const { width, height } = video;
    const scale = Math.min(1.5, 960 / Math.max(width, height));
    const w = Math.max(4, Math.round(width * scale)), h = Math.max(4, Math.round(height * scale));
    if (!worker || size.width !== w || size.height !== h) {
      await worker?.close();
      size = { width: w, height: h };
      worker = openWorker(size, await model(), signal);
    }
    async function detectCrop(rgb, box) {
      if (cropUnavailable) return;
      try {
        const hit = await detectFaceInCrop(rgb, size, video, box, async pixels => {
          cropWorker ??= openWorker({ width: side, height: side }, await model(), signal, false);
          return cropWorker.detect(pixels, side, side);
        });
        if (hit) hit.patch = facePatch(rgb, w, h, hit.box);
        return hit;
      }
      catch (error) {
        signal.throwIfAborted();
        cropUnavailable = true;
        await cropWorker?.close();
        cropWorker = undefined;
        process.stderr.write("Face crop detector unavailable. Continuing with full-frame detections.\n");
      }
    }
    const selected = sampleSelector(faceParameters(request));
    const pending = [];
    const { samples, consume } = adaptiveSamples(
      rgb => worker.detect(rgb, width, height), face => displayFace(face, width, height), cutBetween, detectCrop,
    );
    for await (const picture of decodeFrames(config, request, video, signal, () => {}, {
      decoderWaitMs: 0, decodedFrames: 0,
    }, { outputSize: size })) {
      shots.observe(picture.rgb, w, h, picture.sourceTimeSeconds);
      // The final observation can precede the last decoded picture when the source
      // frame rate exceeds the sampling rate. Flush the last eligible observation.
      if (!selected(picture.sourceTimeSeconds)) continue;
      pending.push(picture);
      if (pending.length > 2) await consume(pending.shift(), false);
    }
    for (let i = 0; i < pending.length; i++) await consume(pending[i], i === pending.length - 1);
    if (!samples.length) throw Error("No face detection samples");
    return samples;
  }
  return {
    async read(request, video, model) {
      if (unavailable || video.frameTimes.length > 600) return;
      try { return await measure(request, video, model); }
      catch (error) {
        signal.throwIfAborted();
        unavailable = true;
        await closeWorkers();
        worker = cropWorker = undefined;
        process.stderr.write("Native face detector unavailable. Resuming dense face detection.\n");
      }
    },
    close: closeWorkers,
  };
}
module.exports = { nativeFaceWindows, interpolateFaces, adaptiveSamples };
