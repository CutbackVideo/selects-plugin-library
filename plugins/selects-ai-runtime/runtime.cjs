#!/usr/bin/env node
'use strict';
// Disable native telemetry before ORT loads: its shutdown callbacks can race
// with process teardown and abort an otherwise successful analysis.
process.env.ORT_DISABLE_TELEMETRY = '1';
const path = require('node:path');
const { StageTimings } = require('./lib/stage-timings.cjs');
const fs = require('node:fs/promises');
const { writeSync } = require('node:fs');
const { readJson, writeJson, ensureEmptyDirectory } = require('./lib/files.cjs');
const { validateRequest } = require('./lib/request.cjs');
const { verifyModel } = require('./lib/models.cjs');
const { probeVideo, decodeFrames } = require('./lib/video.cjs');
const { probeImage, decodeImage } = require('./lib/image.cjs');
const { verifyOutputs } = require('./lib/outputs.cjs');
const { throwIfAborted } = require('./lib/errors.cjs');
const { collectTool } = require('./lib/process.cjs');
const { faceParameters, sampleSelector } = require('./tasks/faces-detect.cjs');

function argument(name) {
  const position = process.argv.indexOf(name);
  if (position === -1 || !process.argv[position + 1]) throw new Error(`Missing ${name}`);
  return path.resolve(process.argv[position + 1]);
}

const controller = new AbortController();
let abortCause = 'canceled';
let outputDir;
let ownsOutput = false;
let finished = false;
let observedPeakRssBytes = process.memoryUsage().rss;
const eventFdPosition = process.argv.indexOf('--event-output-fd');
const eventFd = eventFdPosition === -1 ? 1 : Number(process.argv[eventFdPosition + 1]);
if (![1, 4].includes(eventFd)) throw new Error('Unsupported event output descriptor');
function emit(event) {
  observedPeakRssBytes = Math.max(observedPeakRssBytes, process.memoryUsage().rss);
  writeSync(eventFd, `${JSON.stringify({ ...event, at: new Date().toISOString() })}\n`);
}
function abort(cause) {
  if (finished) return;
  abortCause = cause;
  controller.abort();
  const backstop = setTimeout(() => process.exit(cause === 'interrupted' ? 3 : 2), 2500);
  backstop.unref();
}
async function main() {
  const began = performance.now();
  const timings = new StageTimings();
  const request = validateRequest(await readJson(argument('--request')));
  const config = await readJson(argument('--config'));
  // Measurements belong to this worker, never to the source/model identity.
  config.processMetrics = {};
  outputDir = argument('--output');
  await ensureEmptyDirectory(outputDir);
  ownsOutput = true;
  const emitProgress = progress => emit({ type: 'progress', ...progress });
  emit({ type: 'accepted', task: request.task, pid: process.pid, parentPid: process.ppid });
  emitProgress({ step: 'preparing' });
  if (request.task === 'regions.follow' || request.task === 'regions.track' || request.task === 'faces.analyze') {
    const analyzing = request.task === 'faces.analyze';
    const following = request.task === 'regions.follow';
    const diagnostics = {};
    let document;
    if (following) {
      const { follow, selectTracker } = require('./tasks/regions-follow.cjs');
      const tracker = selectTracker(request.input.follow, config);
      const passes = [];
      diagnostics.regionTracker = { engine: tracker.engine, verification: tracker.verification };
      document = await follow(
        request.input, config.tools.ffmpeg, controller.signal,
        completed => emitProgress({ step: request.task, completed, total: request.input.follow.frameCount }),
        profile => passes.push(profile), tracker, emitProgress,
      );
      if (passes.length) diagnostics.efficientTAM = passes;
      if (tracker.fallback) diagnostics.regionTracker.fallback = tracker.fallback;
    } else if (analyzing) {
      document = await require('./tasks/faces-analyze.cjs').analyze(request, config, outputDir, controller.signal, emitProgress);
    } else {
      document = await require('./tasks/regions-track.cjs').trackRegion(request.input, config.tools.ffmpeg, controller.signal,
        completed => emitProgress({ step: request.task, completed, total: request.input.tracking.frameCount }));
    }
    const key = following ? 'follow' : analyzing ? 'analysis' : 'track';
    if (following && request.input.follow.paged && document.match) {
      await fs.mkdir(path.join(outputDir, 'follow-pages'));
      document = await require('./lib/region-follow-pages.cjs').writeRegionFollowPages(document,
        (index, bytes) => fs.writeFile(path.join(outputDir, 'follow-pages', index + '.json'), bytes, {flag:'wx',signal:controller.signal}), controller.signal);
    }
    if (analyzing) {
      await fs.mkdir(path.join(outputDir, 'portraits'));
      await require('./lib/face-portrait-files.cjs').storeFacePortraits(document.appearances,
        (file, bytes) => fs.writeFile(path.join(outputDir, file), bytes, { flag: 'wx' }), controller.signal);
      await fs.mkdir(path.join(outputDir, 'pages'));
      document = await require('./lib/face-analysis-pages.cjs').writeFacePages(document,
        (hash, bytes) => fs.writeFile(path.join(outputDir, 'pages', hash + '.json'), bytes, {flag:'wx',signal:controller.signal}), controller.signal);
    }
    const filename = key + '.json';
    await fs.writeFile(path.join(outputDir,filename), JSON.stringify(document), {flag:'wx'});
    const summary = { contractVersion: 1, task: request.task, status: 'succeeded', files: { [key]: filename }, metrics: { frames: following ? request.input.follow.frameCount : analyzing ? document.header.frames : document.offsets.length / 4 }, diagnostics };
    await writeJson(path.join(outputDir, 'result.json'), summary);
    await writeJson(path.join(outputDir, 'worker-state.json'), {status: 'succeeded'});
    emit({ type: 'result', result: summary });
    return;
  }
  if (!['auto', 'cpu', 'dml'].includes(config.provider ?? 'cpu')) throw new Error('Unsupported PoC execution provider');
  config.provider ??= request.task === 'person.matte' ? 'auto' : 'cpu';
  if (request.task !== 'person.matte' && config.provider !== 'cpu') throw new Error('Face detection supports only CPU');
  if (config.provider === 'dml' && process.platform !== 'win32') throw new Error('DirectML requires Windows');
  if (!Number.isInteger(config.intraOpNumThreads ?? 4) || (config.intraOpNumThreads ?? 4) < 1) throw new Error('Invalid inference thread limit');
  const model = config.models?.[request.task === 'speakers.detect' ? 'lightAsd' : request.task === 'faces.detect' ? 'yunet' : request.task === 'objects.detect' ? 'yolox' : 'rvm'];
  if (model?.sha256 !== require('./runtime.json').tasks[request.task].sha256) throw new Error('Model checksum differs from the pinned task descriptor');
  await timings.measureAsync('modelChecksum', () => verifyModel(model));
  throwIfAborted(controller.signal);
  const ortVersion = require(path.join(config.ortModule, 'package.json')).version;
  if (ortVersion !== '1.30.0') throw new Error('PoC is pinned to onnxruntime-node 1.30.0');
  const ort = timings.measure('nativeModuleLoad', () => require(config.ortModule));
  const sourceStat = await fs.stat(request.input.source.path);
  if (!sourceStat.isFile()) throw new Error('Source is not a regular file');
  const toolVersions = await timings.measureAsync('toolVersions', () => Promise.all(['ffmpeg', 'ffprobe'].map(async name => {
    const version = await collectTool(config.tools[name], ['-version'], { signal: controller.signal, limit: 256 * 1024, metrics: config.processMetrics, operation: 'toolVersion' });
    return [name, version.split('\n')[0]];
  })));
  const prepareMs = performance.now() - began;
  const probeBegan = performance.now();
  const isImage = request.input.source.kind === 'image';
  const probeMetrics = { cacheHits: 0, toolCalls: 0, toolMilliseconds: 0 };
  const video = await timings.measureAsync('sourceProbe', () => (isImage ? probeImage : probeVideo)(config, request, controller.signal, probeMetrics));
  const probeMs = performance.now() - probeBegan;
  const selectFace = isImage ? null : request.task === 'faces.detect' ? sampleSelector(faceParameters(request)) : request.task === 'objects.detect' ? sampleSelector(require('./tasks/objects-detect.cjs').objectParameters(request)) : null;
  const frameIndices = selectFace ? video.frameTimes.flatMap((time, index) => selectFace(time) ? [index] : []) : undefined;
  const decoderMetrics = { decoderWaitMs: 0, decodedFrames: 0 };
  const memorySampler = setInterval(() => { observedPeakRssBytes = Math.max(observedPeakRssBytes, process.memoryUsage().rss); }, 50);
  memorySampler.unref();
  let result;
  try {
    const context = {
      request, config, outputDir, ort, video, emitProgress, decoderMetrics, signal: controller.signal,
      frames: () => (isImage ? decodeImage : decodeFrames)(config, request, video, controller.signal, emitProgress, decoderMetrics,
        { reuseFrameBuffer: request.task === 'person.matte', frameIndices }),
    };
    const run = request.task === 'speakers.detect' ? require('./tasks/speakers-detect.cjs').runSpeakers : request.task === 'objects.detect' ? require('./tasks/objects-detect.cjs').runObjects : request.task === 'faces.detect' ? require('./tasks/faces-detect.cjs').runFaces : require('./tasks/person-matte.cjs').runMatte;
    result = await timings.measureAsync('task', () => run(context));
    throwIfAborted(controller.signal);
    emitProgress({ step: 'validating-output' });
    await timings.measureAsync('outputValidation', () => verifyOutputs(outputDir, request, result, video));
  } finally {
    clearInterval(memorySampler);
  }
  const finalSourceStat = await fs.stat(request.input.source.path);
  if (finalSourceStat.size !== sourceStat.size || finalSourceStat.mtimeMs !== sourceStat.mtimeMs) throw new Error('Source changed during execution');
  throwIfAborted(controller.signal);
  observedPeakRssBytes = Math.max(observedPeakRssBytes, process.memoryUsage().rss);
  const summary = {
    contractVersion: 1, task: request.task, status: 'succeeded', files: result.files,
    metrics: { ...result.metrics, ...decoderMetrics, probeMetrics, processMetrics: config.processMetrics, runtimeTimings: timings.summary(), prepareMs, probeMs, timelineCached: Boolean(video.timelineCached), totalMs: performance.now() - began, observedPeakRssBytes },
    diagnostics: {
      ...result.diagnostics, node: process.versions.node, electron: process.versions.electron ?? null,
      platform: process.platform, arch: process.arch, ortVersion, requestedProvider: config.provider,
      modelSha256: model.sha256, timestampOriginSeconds: video.timestampOriginSeconds,
      tools: Object.fromEntries(toolVersions), decoderPixelFormat: 'rgb24', colorConversion: 'ffmpeg-default',
      sourceSampleAspectRatio: video.sourceSampleAspectRatio, pixelAspectRatioPolicy: video.pixelAspectRatioPolicy,
      ...(isImage ? { sourceKind: 'image', imageFormat: video.imageFormat, exifOrientation: video.exifOrientation,
        orientationPolicy: 'exif-display-orientation', encodedFrameSize: { width: video.encodedWidth, height: video.encodedHeight } } : {}),
      source: { byteSize: sourceStat.size, modificationTimeMs: sourceStat.mtimeMs },
    },
  };
  await writeJson(path.join(outputDir, 'result.json'), summary);
  throwIfAborted(controller.signal);
  await writeJson(path.join(outputDir, 'worker-state.json'), { status: 'succeeded' });
  throwIfAborted(controller.signal);
  emit({ type: 'result', result: summary });
}

async function runEntry() {
  if (await require('./lib/webgpu-worker-launch.cjs').maybeLaunchWebGpuWorker()) return;
  process.once('SIGTERM', () => abort('canceled'));
  process.once('SIGINT', () => abort('canceled'));
  process.once('disconnect', () => abort('interrupted'));
  process.on('message', message => {
    if (message?.type === 'stop' && ['canceled', 'interrupted'].includes(message.cause)) abort(message.cause);
  });
  await main();
  finished = true;
  if (process.connected) process.disconnect();
}

runEntry().catch(async error => {
  const status = controller.signal.aborted ? abortCause : 'failed';
  const failure = { status, error: { code: status === 'interrupted' ? 'JOB_INTERRUPTED' : error.code ?? (status === 'failed' ? 'RUNTIME_FAILED' : 'JOB_CANCELED'), message: error.message } };
  if (ownsOutput) await fs.rm(path.join(outputDir, 'result.json'), { force: true }).catch(() => {});
  if (ownsOutput) await writeJson(path.join(outputDir, 'worker-state.json'), failure).catch(() => {});
  emit({ type: 'error', ...failure });
  process.exitCode = status === 'failed' ? 1 : status === 'interrupted' ? 3 : 2;
  finished = true;
  if (process.connected) process.disconnect();
});
