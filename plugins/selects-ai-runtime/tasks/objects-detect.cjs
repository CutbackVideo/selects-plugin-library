'use strict';

const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { StageTimings } = require('../lib/stage-timings.cjs');
const { writeJson } = require('../lib/files.cjs');
const { throwIfAborted } = require('../lib/errors.cjs');
const { createVerifiedModelSession } = require('../lib/models.cjs');
const { YOLOX_INPUT_SIZE, YOLOX_PAD_VALUE, rgbToYoloxBlob, decodeYolox } = require('../lib/yolox-decode.cjs');
const { faceParameters, sampleSelector } = require('../lib/face-sampling.cjs');
const { linkObjects } = require('../lib/object-tracks.cjs');

const YOLOX_MODEL_SHA256 = 'c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d';
const DEFAULT_SAMPLE_EVERY_SECONDS = 0.2;
/** A box this sure may begin a track. */
const DEFAULT_SCORE_THRESHOLD = 0.4;
/** A weaker box, down to this, only continues a track. */
const CONTINUE_SCORE = 0.15;

/** The face request rules with this task's own defaults. */
function objectParameters(request) {
  const input = request.input ?? {};
  const image = input.source?.kind === 'image';
  return faceParameters({
    ...request,
    input: {
      ...input,
      ...(image ? {} : { sampleEverySeconds: input.sampleEverySeconds ?? DEFAULT_SAMPLE_EVERY_SECONDS }),
      scoreThreshold: input.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD,
    },
  });
}

async function runObjects(context) {
  const { request, config, outputDir, ort, video, frames, emitProgress, signal } = context;
  throwIfAborted(signal);
  const parameters = objectParameters(request);
  const model = config.models?.yolox;
  if (!model?.path) throw new Error('Missing config.models.yolox.path');
  const image = request.input.source?.kind === 'image';
  const total = video.frameTimes.filter(sampleSelector(parameters)).length;
  if (total === 0) throw new Error('No source frames are available in the requested range');
  await emitProgress({ step: 'loading-model', completed: 0, total: 1 });
  const options = { executionProviders: ['cpu'], graphOptimizationLevel: 'all' };
  if (config.intraOpNumThreads !== undefined) options.intraOpNumThreads = config.intraOpNumThreads;
  const started = performance.now();
  const timings = new StageTimings();
  const session = await timings.measureAsync('modelLoad', () => createVerifiedModelSession(ort, { path: model.path, sha256: YOLOX_MODEL_SHA256 }, options));
  const continueScore = Math.min(CONTINUE_SCORE, parameters.scoreThreshold);
  const raw = [];
  let tensorData, inferenceMilliseconds = 0, previousTime = -Infinity;
  let result;
  try {
    if (session.inputNames.length !== 1 || session.outputNames.length !== 1) throw new Error('YOLOX requires one input and one output tensor');
    await emitProgress({ step: 'objects.detect', completed: 0, total });
    const select = sampleSelector(parameters);
    const iterator = (await frames())[Symbol.asyncIterator]();
    try {
      while (true) {
        const { value: frame, done } = await timings.measureAsync('mediaDecodeWait', () => iterator.next());
        if (done) break;
        throwIfAborted(signal);
        if (frame.sourceTimeSeconds < previousTime) throw new Error('Source frames must arrive in timestamp order');
        previousTime = frame.sourceTimeSeconds;
        if (!select(frame.sourceTimeSeconds)) continue;
        const blob = timings.measure('objectInput', () => rgbToYoloxBlob(frame.rgb, video.width, video.height, tensorData));
        tensorData = blob.data;
        const inputTensor = new ort.Tensor('float32', tensorData, [1, 3, YOLOX_INPUT_SIZE, YOLOX_INPUT_SIZE]);
        let outputs;
        const inferenceStarted = performance.now();
        try {
          outputs = await timings.measureAsync('objectInference', () => session.run({ [session.inputNames[0]]: inputTensor }));
          inferenceMilliseconds += performance.now() - inferenceStarted;
          throwIfAborted(signal);
          const objects = timings.measure('objectOutput', () => decodeYolox(outputs[session.outputNames[0]].data, blob.ratio, video.width, video.height, continueScore));
          raw.push({ index: frame.index, sourceTimeSeconds: frame.sourceTimeSeconds, objects });
        } finally {
          inputTensor.dispose?.();
          if (outputs) for (const tensor of Object.values(outputs)) tensor.dispose?.();
        }
        await emitProgress({ step: 'objects.detect', completed: raw.length, total });
      }
    } finally { await iterator.return?.(); }
    if (raw.length !== total) throw new Error(`Decoded ${raw.length} samples; expected ${total} from source PTS`);
    // One picture has no neighbours to confirm a box: keep what begins a track.
    const linked = timings.measure('objectTracks', () => linkObjects(raw, { startScore: parameters.scoreThreshold, minSamples: image ? 1 : undefined }));
    const preprocessing = {
      kind: 'bilinear-top-left-pad', padValue: YOLOX_PAD_VALUE, tensorLayout: 'NCHW', channels: 'BGR', valueRange: [0, 255],
      inputSize: { width: YOLOX_INPUT_SIZE, height: YOLOX_INPUT_SIZE },
    };
    await timings.measureAsync('outputWrite', () => writeJson(path.join(outputDir, 'objects.json'), {
      contractVersion: 1, task: 'objects.detect',
      ...(image ? { sourceKind: 'image' } : {}),
      model: { id: 'yolox-nano-0.1.1rc0', sha256: YOLOX_MODEL_SHA256 },
      coordinateSpace: 'display-pixels', frameSize: { width: video.width, height: video.height },
      boxFormat: 'xyxy', trackingScope: 'request',
      parameters: { ...parameters, continueScore }, preprocessing,
      samples: linked.samples, tracks: linked.tracks,
    }));
    result = {
      files: { detections: 'objects.json' },
      metrics: {
        sampleCount: raw.length, trackCount: linked.tracks.length,
        personTrackCount: linked.tracks.filter(t => t.class === 'person').length,
        objectCount: linked.samples.reduce((sum, s) => sum + s.objects.length, 0),
        inferenceMilliseconds, elapsedMilliseconds: performance.now() - started,
      },
      diagnostics: { provider: 'cpu', modelSha256: YOLOX_MODEL_SHA256, preprocessing, tracking: true },
    };
  } finally {
    await timings.measureAsync('modelRelease', () => session.release());
  }
  result.metrics.stageTimings = timings.summary();
  return result;
}

module.exports = { runObjects, objectParameters, YOLOX_MODEL_SHA256 };
