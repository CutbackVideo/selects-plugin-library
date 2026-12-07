"use strict";
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);
const fs = require("node:fs/promises");
const { probeVideo, decodeFrames } = require("../lib/video.cjs");
const { prefetchFaceCoverage, mergeFaceCoverage, readFaceCoverage } = require("../lib/face-coverage.cjs");
const { runFaces, openFaceDetector, YUNET_MODEL_SHA256 } = require("./faces-detect.cjs");
const { analyzeFaces } = require("../lib/analyze-faces.cjs");
const { createVerifiedModelSession, loadVerifiedModelBytes } = require("../lib/models.cjs");
const { faceEmbedding } = require("../lib/sface.cjs");
const { portraitFrame } = require("../lib/portrait-evidence.cjs");
const { trackingFrameCache } = require("../lib/tracking-frame-cache.cjs");
const { trackingFrameFile } = require("../lib/tracking-frame-file.cjs");
const { nanoTrackPool } = require("../lib/nanotrack-worker.cjs");
const { trackRegion } = require("./regions-track.cjs");
const { nativeFaceWindows } = require("../lib/native-face-window.cjs");
const { faceMotionField } = require("../lib/face-motion-field.cjs");
const { deflateSync, crc32 } = require("node:zlib");
function portraitPng(rgb) {
  function chunk(name, data) {
    const payload = Buffer.concat([Buffer.from(name), data]),
      size = Buffer.alloc(4),
      crc = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(payload));
    return Buffer.concat([size, payload, crc]);
  }
  const header = Buffer.from([0, 0, 0, 64, 0, 0, 0, 64, 8, 2, 0, 0, 0]);
  const rows = Buffer.alloc(64 * 193);
  for (let y = 0; y < 64; y++)
    rows.set(rgb.subarray(y * 192, (y + 1) * 192), y * 193 + 1);
  return (
    "data:image/png;base64," +
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]).toString("base64")
  );
}
// FFmpeg stores individual seek times in microseconds. When the source tick is
// coarser, frame / fps rounds back to the same integer PTS as the window read.
// The caller also verifies every timestamp against the requested editing clock.
function exactPortraitClock(video, fps) {
  if (!video || video.rotation !== 0) return false;
  const [tick, rate] = video.timeBase.split("/").map(Number);
  const [num, den] = (video.averageFrameRate ?? "").split("/").map(Number);
  return tick / rate > 2e-6 && num / den === fps;
}
async function analyze(request, config, outputDir, signal, emitProgress) {
  const { input } = request,
    { fps, frameCount } = input.analysis;
  const ort = require(config.ortModule);
  const cache = trackingFrameCache(input, signal, process.platform === "win32");
  const windows = [];
  const shots = require("../lib/shot-boundaries.cjs").shotBoundaries(input.sourceRange.startSeconds, fps, frameCount);
  let width, height;
  async function pictureAt(frame) {
    const { stdout } = await run(
      config.tools.ffmpeg,
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-ss",
        String(input.sourceRange.startSeconds + frame / fps),
        "-i",
        input.source.path,
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
        "-vf",
        "scale=" + width + ":" + height,
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { signal, encoding: "buffer", maxBuffer: width * height * 3 + 65536 },
    );
    return stdout.length === width * height * 3
      ? portraitFrame(stdout, width, height, portraitPng)
      : null;
  }

  const scratch = await fs.mkdtemp(path.join(outputDir, "detect-"));
  const frameFile =
    process.platform === "win32"
      ? trackingFrameFile(input, config.tools.ffmpeg, scratch, signal)
      : undefined;
  const frames = frameFile
    ? (r, w, h, decode, readerSignal) =>
        cache.frameAligned
          ? frameFile.frames(r, w, h, decode, cache.frames, readerSignal)
          : cache.frames(r, w, h, decode, readerSignal)
    : cache.frames;
  const pool = nanoTrackPool(
    signal,
    frameFile &&
      ((r, w, h) => cache.frameAligned && frameFile.indexFor(r, w, h)),
  );
  const nativeDetector = nativeFaceWindows(input, config, shots, signal);
  const sharedMotion = faceMotionField(input, config.tools.ffmpeg, scratch, signal, () => windows.at(-1)?.video.lastPicture);
  let recognizer, detector, modelBytes;
  try {
    recognizer = await createVerifiedModelSession(ort, config.models.sface, {
      executionProviders: ["cpu"],
      intraOpNumThreads: 2,
      logSeverityLevel: 3,
    });
    return await analyzeFaces(input, {
      detectionPages: require("../lib/face-detection-pages.cjs").faceDetectionPages(
        scratch, Math.max(1, Math.floor(fps * 5)), signal),
      embed: (pixels) => faceEmbedding(ort, recognizer, pixels),
      parallelTracking: true,
      shotStarts: shots.starts,
      signal,
      progress: (completed) =>
        emitProgress({ step: "faces.analyze", completed, total: frameCount }),
      prepareWindows:
        process.platform === "darwin"
          ? (windows) => prefetchFaceCoverage(windows, input.source, signal)
          : undefined,
      async detect(sourceRange, coverage) {
        const req = {
          ...request,
          task: "faces.detect",
          input: {
            source: input.source,
            sourceRange,
            denseFaces: true,
            scoreThreshold: 0.4,
            sampleEverySeconds: 1 / (2 * fps),
          },
        };
        const video = await probeVideo(config, req, signal, {
          cacheHits: 0,
          toolCalls: 0,
          toolMilliseconds: 0,
        });
        cache.observe(video);
        windows.push({ req, video });
        if (cache.frameAligned) frameFile?.prepare(windows[0].video);
        ({ width, height } = video);
        const samples = await nativeDetector.read(req, video, () => {
          modelBytes ??= loadVerifiedModelBytes({ path: config.models.yunet.path, sha256: YUNET_MODEL_SHA256 });
          return modelBytes;
        });
        if (samples) {
          mergeFaceCoverage(samples, await (coverage ?? readFaceCoverage(req.input, signal)));
          return { samples, lastPicture: video.lastPicture, frameSize: { width, height },
            model: { id: "yunet-2023mar", sha256: YUNET_MODEL_SHA256 } };
        }
        detector ??= await openFaceDetector(ort, config);
        await runFaces({
          detector,
          request: req,
          coverage,
          config,
          outputDir: scratch,
          ort,
          video,
          signal,
          emitProgress: () => {},
          frames: async function* () {
            for await (const frame of decodeFrames(
              config,
              req,
              video,
              signal,
              () => {},
              {
                decoderWaitMs: 0,
                decodedFrames: 0,
              },
              { reuseFrameBuffer: process.platform === "win32" },
            )) {
              shots.observe(frame.rgb, width, height, frame.sourceTimeSeconds);
              yield frame;
            }
          },
        });
        const result = JSON.parse(await fs.readFile(path.join(scratch, "faces.json"), "utf8"));
        return { ...result, lastPicture: video.lastPicture };
      },
      async *readPictures(frames) {
        if (
          !cache.frameAligned ||
          (!Number.isInteger(fps) &&
            !(
              process.platform === "win32" &&
              exactPortraitClock(windows[0]?.video, fps)
            ))
        ) {
          const { readSeekPortraits } = require("../lib/portrait-seek-frames.cjs");
          async function* decode({ req, video }, indices) {
            for await (const frame of decodeFrames(
              config, req, video, signal, () => {},
              { decoderWaitMs: 0, decodedFrames: 0 },
              { frameIndices: indices, reuseFrameBuffer: true },
            )) yield [frame.index, portraitFrame(frame.rgb, width, height, portraitPng)];
          }
          yield* readSeekPortraits(frames, windows, input, decode, pictureAt, signal);
          return;
        }
        const pending = frames.sort((a, b) => a - b);
        let next = 0;
        for (const { req, video } of windows) {
          if (next === pending.length) break;
          const first = Math.round(video.frameTimes[0] * fps);
          const indices = [];
          while (
            next < pending.length &&
            pending[next] < first + video.frameTimes.length
          )
            indices.push(pending[next++] - first);
          if (!indices.length) continue;
          const wanted = new Set(indices);
          for await (const frame of decodeFrames(
            config,
            req,
            video,
            signal,
            () => {},
            {
              decoderWaitMs: 0,
              decodedFrames: 0,
            },
            { frameIndices: indices, reuseFrameBuffer: true },
          )) {
            if (wanted.has(frame.index))
              yield [
                first + frame.index,
                portraitFrame(frame.rgb, width, height, portraitPng),
              ];
          }
        }
      },
      track: async ({ startSeconds, ...tracking }) => {
        const motion = await sharedMotion.follow(startSeconds, tracking);
        if (motion) return motion;
        return trackRegion(
          { source: input.source, sourceRange: { startSeconds }, tracking },
          config.tools.ffmpeg,
          signal,
          () => {},
          frames,
          pool,
        ).catch((error) => {
          signal.throwIfAborted();
          return null;
        });
      },
    });
  } finally {
    try {
      await Promise.all([pool.close(), frameFile?.close(), sharedMotion.close(), nativeDetector.close()]);
    } finally {
      try {
        await Promise.all([recognizer?.release(), detector?.release()]);
      } finally {
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
  }
}
module.exports = { analyze };
