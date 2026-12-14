#!/usr/bin/env node
'use strict';
// Disable native telemetry before ORT loads: its shutdown callbacks can race
// with process teardown and abort an otherwise successful analysis.
process.env.ORT_DISABLE_TELEMETRY = '1';
const path = require('node:path');
const fs = require('node:fs/promises');
const { MODELS, ORT_VERSION } = require('./lib/runtime-assets.cjs');
const { digestFile, downloadAsset } = require('./lib/runtime-download.cjs');
const { prepareEnvironment } = require('./lib/runtime-environment.cjs');
const { writeJson } = require('./lib/files.cjs');
const { collectTool } = require('./lib/process.cjs');
const { ensureCacheDirectory } = require('./lib/runtime-cache.cjs');
const { resolveRuntimeTool } = require('./lib/runtime-tools.cjs');
const { createVerifiedModelSession, verifyModel } = require('./lib/models.cjs');

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`Missing ${name}`);
  return process.argv[index + 1];
}
const controller = new AbortController();
let finished = false;
function abort() {
  if (finished) return;
  controller.abort(new Error('Runtime preparation canceled'));
  const backstop = setTimeout(() => process.exit(2), 2500); backstop.unref();
}
process.once('SIGTERM', abort);
process.once('SIGINT', abort);
process.once('disconnect', abort);
process.on('message', message => { if (message?.type === 'stop') abort(); });
function emit(progress) { process.stdout.write(`${JSON.stringify({ type: 'progress', ...progress })}\n`); }

async function prepareNanoTrack() {
  const worker = process.platform === 'win32' ? 'selects-nanotrack.exe' : 'selects-nanotrack';
  const filename = path.join(__dirname, 'native/bin', worker);
  const hashes = require('./native/bin-sha256.json');
  if (await digestFile(filename) !== hashes[worker]) throw new Error('Invalid NanoTrack worker');
  for (const model of ['nanotrack_backbone_sim.onnx', 'nanotrack_head_sim.onnx']) {
    if (await digestFile(path.join(__dirname, 'models', model)) !== hashes[model]) throw new Error('Invalid NanoTrack model: ' + model);
  }
  if (process.platform !== 'win32') await fs.chmod(filename, 0o755);
}

async function main() {
  const task = argument('--task'), model = MODELS[task === 'faces.analyze' ? 'faces.detect' : task];
  if (task === 'regions.track' || task === 'regions.follow') {
    const tools = { ffmpeg: await resolveRuntimeTool(argument('--ffmpeg')) };
    const config = { tools };
    if (task === 'regions.follow' && process.platform === 'darwin' && process.arch === 'arm64') {
      const root = path.resolve(argument('--cache'), 'efficient-v1');
      const installed = await fs.lstat(root).catch(err => {
        if (err.code !== 'ENOENT') throw err;
      });
      if (installed) {
        if (!installed.isDirectory() || installed.uid !== process.getuid() || (installed.mode & 0o022))
          throw Error('Invalid EfficientTAM installation');
        const executable = path.join(root, 'python/bin/python3.12');
        if (await digestFile(executable) !== '6520e7641f42d4a2922f3e3663f75a2049b38c5dc5d740a3e66ecbb2ebef13e7')
          throw Error('Invalid EfficientTAM interpreter');
        config.efficientPython = executable;
      }
    }
    if (!config.efficientPython) await prepareNanoTrack();
    await writeJson(path.resolve(argument('--output')), config);
    return;
  }
  if (!model) throw new Error('Unsupported runtime task');
  const cache = path.resolve(argument('--cache'));
  await fs.mkdir(cache, { recursive: true });
  const stat = await fs.lstat(cache);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid runtime cache');
  const ortModule = await prepareEnvironment(cache, `${process.platform}-${process.arch}`, { signal: controller.signal, emit });
  await ensureCacheDirectory(cache, 'models');
  // Frame timelines of probed sources, reused by later jobs on the same file (lib/timeline-cache.cjs).
  const timelineCache = await ensureCacheDirectory(cache, 'timelines');
  const modelPath = model.bundled ? path.join(__dirname, model.bundled) : await downloadAsset(model, path.join(cache, 'models', `${model.sha256}.onnx`), { signal: controller.signal, emit, step: 'download-model' });
  controller.signal.throwIfAborted();
  emit({ step: 'verify-runtime' });
  let ort;
  try { ort = require(ortModule); }
  catch (error) {
    error.message = `ONNX native module could not load on ${process.platform}/${process.arch}: ${error.message}` +
      (process.platform === 'win32' ? '. The pinned Windows build requires Microsoft Visual C++ 2019-or-newer x64 runtime (MSVCP140, MSVCP140_1, MSVCP140_ATOMIC_WAIT, VCRUNTIME140 and VCRUNTIME140_1 DLLs).' : '');
    throw error;
  }
  if (require(path.join(ortModule, 'package.json')).version !== ORT_VERSION) throw new Error('Unexpected ONNX Runtime version');
  const session = await createVerifiedModelSession(ort, { path: modelPath, sha256: model.sha256 }, { executionProviders: ['cpu'], intraOpNumThreads: 4 });
  await session.release();
  controller.signal.throwIfAborted();
  const tools = { ffmpeg: await resolveRuntimeTool(argument('--ffmpeg')), ffprobe: await resolveRuntimeTool(argument('--ffprobe')) };
  for (const executable of Object.values(tools)) await collectTool(executable, ['-version'], { signal: controller.signal, limit: 256 * 1024 });
  let webgpu, webgpuPreparationFailure;
  if (task === 'person.matte' && process.platform === 'darwin' && process.arch === 'arm64') {
    try { webgpu = await require('./lib/webgpu-environment.cjs').prepareWebGpuEnvironment(cache, { signal: controller.signal, emit }); }
    catch (error) {
      controller.signal.throwIfAborted();
      webgpuPreparationFailure = String(error.message).slice(0, 2048);
      emit({ step: 'gpu-backend-unavailable' });
    }
  }
  const models = { [model.name]: { path: modelPath, sha256: model.sha256 } };
  if (task === 'speakers.detect') {
    const face = MODELS['faces.detect'];
    models.yunet = {path: await downloadAsset(face, path.join(cache, 'models', `${face.sha256}.onnx`), {signal: controller.signal, emit, step:'download-model'}), sha256: face.sha256};
    await verifyModel(models.yunet);
  }
  controller.signal.throwIfAborted();
  if (task === 'faces.analyze') {
    const sface = MODELS[task];
    const file = await downloadAsset(sface, path.join(cache, 'models', sface.sha256 + '.onnx'), { signal: controller.signal, emit, step: 'download-model' });
    models.sface = { path: file, sha256: sface.sha256 };
    await verifyModel(models.sface);
    await prepareNanoTrack();
  }
  await writeJson(path.resolve(argument('--output')), {
    ortModule, tools, models, provider: 'cpu', intraOpNumThreads: 4, timelineCache,
    ...(webgpu ? { webgpu } : {}),
    ...(webgpuPreparationFailure ? { webgpuPreparationFailure } : {}),
  });
  // CPU preparation has no live adapter decision to refresh. The host may
  // reuse this config while these immutable dependencies and runtime source
  // remain unchanged. Inference still creates fresh, hash-verified sessions.
  if (task === 'faces.detect' || task === 'speakers.detect') {
    await writeJson(path.join(path.dirname(path.resolve(argument('--output'))), 'preparation-reuse.json'), {
      version: 1,
      paths: [path.resolve(ortModule, '../..'), ...Object.values(models).map(model => model.path), ...Object.values(tools)],
    });
  }
  controller.signal.throwIfAborted();
  emit({ step: 'ready' });
}
if (require.main === module) main().then(() => {
  finished = true; if (process.connected) process.disconnect();
}).catch(error => {
  process.stdout.write(`${JSON.stringify({ type: 'error', message: error.message })}\n`);
  process.exitCode = controller.signal.aborted ? 2 : 1;
  finished = true; if (process.connected) process.disconnect();
});
