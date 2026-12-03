"use strict";
const path = require("node:path");
const { createInterface } = require("node:readline");
const { startTool } = require("./process.cjs");
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");
const { decodeFrames } = require("./video.cjs");
const { faceParameters, sampleSelector } = require("./face-sampling.cjs");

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

function openWorker(size, model, signal) {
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

function nativeFaceWindows(input, config, shots, signal) {
  let worker, size, unavailable = false;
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
    const selected = sampleSelector(faceParameters(request));
    const samples = [], pending = [];
    let last;
    async function consume(frame, terminal) {
      const { index, sourceTimeSeconds: time, rgb } = frame;
      const sample = { index, sourceTimeSeconds: time, faces: [] };
      const i = samples.push(sample) - 1;
      if (i % 2 && !terminal && last && !cutBetween(last.time, time)) return;
      const faces = await worker.detect(rgb, width, height);
      sample.faces = faces.map(f => displayFace(f, width, height));
      if (last && !cutBetween(last.time, time) && time > last.time && time - last.time <= .25) {
        for (let j = last.index + 1; j < i; j++) {
          const weight = (samples[j].sourceTimeSeconds - last.time) / (time - last.time);
          samples[j].faces = interpolateFaces(last.faces, faces, weight).map(f => displayFace(f, width, height));
        }
      }
      last = { index: i, faces, time };
    }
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
        await worker?.close();
        worker = undefined;
        process.stderr.write("Native face detector unavailable. Resuming dense face detection.\n");
      }
    },
    async close() { await worker?.close(); },
  };
}
module.exports = { nativeFaceWindows, interpolateFaces };
