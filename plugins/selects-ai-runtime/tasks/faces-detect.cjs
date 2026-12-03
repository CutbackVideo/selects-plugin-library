'use strict';

const { readFaceCoverage, mergeFaceCoverage } = require('../lib/face-coverage.cjs');
const path = require('node:path');
const { StageTimings } = require('../lib/stage-timings.cjs');
const { performance } = require('node:perf_hooks');
const { writeJson } = require('../lib/files.cjs');
const { throwIfAborted } = require('../lib/errors.cjs');
const { createVerifiedModelSession } = require('../lib/models.cjs');
const { YUNET_INPUT_SIZE, rgbToLetterboxBlob, decodeYuNet, mapFaceToDisplay } = require('../lib/yunet-decode.cjs');
const { faceParameters, sampleSelector } = require('../lib/face-sampling.cjs');
const { detectDenseFaces } = require('../lib/dense-faces.cjs');

const YUNET_MODEL_SHA256 = '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4';

function openFaceDetector(ort, config) {
  const model = config.models?.yunet;
  if (!model?.path) throw new Error('Missing config.models.yunet.path');
  const options = { executionProviders: ['cpu'], graphOptimizationLevel: 'all' };
  if (config.intraOpNumThreads !== undefined) options.intraOpNumThreads = config.intraOpNumThreads;
  return createVerifiedModelSession(ort, { path: model.path, sha256: YUNET_MODEL_SHA256 }, options);
}

async function runFaces(context) {
  const { request, config, outputDir, ort, video, frames, emitProgress, signal } = context;
  throwIfAborted(signal);
  const parameters = faceParameters(request);
  const provider = config.provider ?? 'cpu';
  if (provider !== 'cpu') throw new Error('YuNet PoC currently supports the CPU provider only');
  const modelSha256 = YUNET_MODEL_SHA256;
  const selectForTotal = sampleSelector(parameters);
  const total = video.frameTimes.filter(selectForTotal).length;
  if (total === 0) throw new Error('No source frames are available in the requested range');
  await emitProgress({ step: 'loading-model', completed: 0, total: 1 });
  const started = performance.now();
  const timings = new StageTimings();
  let result;
  const session = context.detector ?? await timings.measureAsync('modelLoad', () => openFaceDetector(ort, config));
  let tensorData;
  const samples = [];
  const select = sampleSelector(parameters);
  let inferenceMilliseconds = 0;
  let discardedPaddingFaces = 0;
  let previousTime = -Infinity;
  let preprocessing;
  const coverageController = new AbortController();
  const coverage = context.coverage ?? readFaceCoverage(request.input, AbortSignal.any([signal, coverageController.signal]));
  try {
    if (session.inputNames.length !== 1) throw new Error('YuNet requires exactly one input tensor');
    throwIfAborted(signal);
    await emitProgress({ step: 'faces.detect', completed: 0, total });
    const iterator = (await frames())[Symbol.asyncIterator]();
    try {
      while (true) {
        const { value: frame, done } = await timings.measureAsync('mediaDecodeWait', () => iterator.next());
        if (done) break;
        throwIfAborted(signal);
        if (frame.sourceTimeSeconds < previousTime) throw new Error('Source frames must arrive in timestamp order');
        previousTime = frame.sourceTimeSeconds;
        if (!select(frame.sourceTimeSeconds)) continue;
        const detect = async (rgb, width, height) => {
          let tilePreprocessing;
          const inputTensor = timings.measure('faceInput', () => {
            tilePreprocessing = rgbToLetterboxBlob(rgb, width, height, tensorData);
            preprocessing ??= tilePreprocessing;
            tensorData = tilePreprocessing.data;
            return new ort.Tensor('float32', tensorData, [1, 3, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE]);
          });
          let outputs;
          let detected;
          const inferenceStarted = performance.now();
          try {
            outputs = await timings.measureAsync('faceInference', () => session.run({ [session.inputNames[0]]: inputTensor }));
            inferenceMilliseconds += performance.now() - inferenceStarted;
            throwIfAborted(signal);
            detected = timings.measure('faceOutput', () => decodeYuNet(Object.fromEntries(Object.entries(outputs).map(([name, tensor]) => [name, tensor.data])),
              YUNET_INPUT_SIZE, YUNET_INPUT_SIZE, { score: parameters.scoreThreshold }));
          } finally {
            inputTensor.dispose?.();
            if (outputs) for (const tensor of Object.values(outputs)) tensor.dispose?.();
          }
          const faces = detected.map((face) => mapFaceToDisplay(face, tilePreprocessing, width, height)).filter(Boolean);
          discardedPaddingFaces += detected.length - faces.length;
          return faces;
        };
        const faces = parameters.denseFaces
          ? await detectDenseFaces(frame.rgb, video.width, video.height, detect)
          : await detect(frame.rgb, video.width, video.height);
        samples.push({ index: frame.index, sourceTimeSeconds: frame.sourceTimeSeconds, faces });
        await emitProgress({ step: 'faces.detect', completed: samples.length, total });
      }
    } finally { await iterator.return?.(); }
    if (samples.length !== total) throw new Error(`Decoded ${samples.length} samples; expected ${total} from source PTS`);
    throwIfAborted(signal);
    mergeFaceCoverage(samples, await coverage);
    throwIfAborted(signal);
    const faceCount = samples.reduce((sum, sample) => sum + sample.faces.length, 0);
    const preprocessingInfo = {
      kind: 'bilinear-top-left-zero-pad', tensorLayout: 'NCHW', channels: 'BGR', valueRange: [0, 255],
      inputSize: { width: YUNET_INPUT_SIZE, height: YUNET_INPUT_SIZE },
      contentSize: { width: preprocessing.contentWidth, height: preprocessing.contentHeight },
      noUpscale: true,
    };
    await timings.measureAsync('outputWrite', () => writeJson(path.join(outputDir, 'faces.json'), {
      contractVersion: 1, task: 'faces.detect',
      ...(request.input.source?.kind === 'image' ? { sourceKind: 'image' } : {}),
      model: { id: 'yunet-2023mar', sha256: modelSha256 },
      coordinateSpace: 'display-pixels', frameSize: { width: video.width, height: video.height },
      boxFormat: 'xyxy', landmarkOrder: ['rightEye', 'leftEye', 'nose', 'rightMouth', 'leftMouth'],
      parameters, preprocessing: preprocessingInfo, samples,
    }));
    result = {
      files: { detections: 'faces.json' },
      metrics: {
        sampleCount: samples.length, faceCount,
        emptySampleCount: samples.filter((sample) => sample.faces.length === 0).length,
        inferenceMilliseconds, elapsedMilliseconds: performance.now() - started,
      },
      diagnostics: { provider, modelSha256, preprocessing: preprocessingInfo, discardedPaddingFaces, tracking: false },
    };
  } finally {
    if (!context.coverage) {
      coverageController.abort();
      await coverage;
    }
    if (!context.detector) await timings.measureAsync('modelRelease', () => session.release());
  }
  result.metrics.stageTimings = timings.summary();
  return result;
}

module.exports = { runFaces, openFaceDetector, faceParameters, sampleSelector, YUNET_MODEL_SHA256 };
