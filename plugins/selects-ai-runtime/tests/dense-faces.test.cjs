'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { detectDenseFaces } = require('../lib/dense-faces.cjs');

const face = (x, y, size, score) => ({
  box: { xmin: x, ymin: y, xmax: x + size, ymax: y + size },
  landmarks: [{ x: x + 1, y: y + 1 }],
  score,
});

test('adds overlapping tile detections as coverage while keeping whole-frame faces', async () => {
  const width = 1280;
  const height = 720;
  const frame = new Uint8Array(width * height * 3);
  const whole = Array.from({ length: 8 }, (_, i) => face(50 + i * 30, 230, 20, .65));
  let pass = 0;
  const actual = await detectDenseFaces(frame, width, height, async (rgb, w, h) => {
    pass++;
    if (pass === 1) {
      assert.equal(rgb, frame);
      return whole;
    }
    assert.equal(rgb.length, w * h * 3);
    if (pass === 2) return [face(50, 230, 20, .9), face(660, 350, 20, .84)];
    if (pass === 3) return [face(97, 350, 20, .9), face(0, 80, 20, .92)];
    return [];
  });
  assert.equal(pass, 6);
  assert.deepEqual(actual, [
    ...whole,
    { ...face(660, 350, 20, .9), coverageOnly: true },
  ]);
});

test('runs one scan for a sparse scene', async () => {
  const input = new Uint8Array(1920 * 1080 * 3);
  let calls = 0;
  const found = [face(550, 241, 20, .9)];
  const actual = await detectDenseFaces(input, 1920, 1080, async () => {
    calls++;
    return found;
  });
  assert.equal(calls, 1);
  assert.equal(actual, found);
});

test('uses a held VFR picture between consecutive detections', async () => {
  const { analyzeFaces } = require('../lib/analyze-faces.cjs');
  const input = { analysis: { fps: 25, frameCount: 5 }, sourceRange: { startSeconds: 0, endSeconds: 0.2 } };
  const samples = [0, 0.04, 0.16].map((sourceTimeSeconds, index) => ({ index, sourceTimeSeconds, faces: [] }));
  samples[1].faces = [face(8, 8, 8, 0.9)];
  const callbacks = {
    detect: async () => ({ frameSize: { width: 32, height: 32 }, model: {}, samples }),
    pictureAt: async () => null, progress: () => {}, track: async () => null,
    signal: new AbortController().signal,
  };
  const { observedFaceBoxes } = await analyzeFaces(input, callbacks);
  const held = [[0.25, 0.25, 0.5, 0.5]];
  assert.deepEqual(observedFaceBoxes, [[], held, held, held, []]);
  samples[2].index++;
  await assert.rejects(analyzeFaces(input, callbacks), /Missing source frame/);
});

test('prefetches four coverage windows, consumes them in order and drains workers on early exit', async () => {
  const { prefetchFaceCoverage } = require('../lib/face-coverage.cjs');
  const starts = [];
  const drained = [];
  const finish = [];
  const windows = Array.from({ length: 7 }, (_, i) => ({
    range: { startSeconds: i * 5, endSeconds: (i + 1) * 5 },
  }));
  const read = ({ sourceRange }, signal) => {
    const index = starts.push(sourceRange) - 1;
    return new Promise((resolve) => {
      finish[index] = () => resolve(index);
      signal.addEventListener('abort', () => setImmediate(resolve), { once: true });
    }).finally(() => drained.push(index));
  };
  const stream = prefetchFaceCoverage(windows.values(), {}, new AbortController().signal, read);
  await assert.rejects(async () => {
    for await (const { range, coverage } of stream) {
      if (range === windows[0].range) {
        assert.deepEqual(starts, windows.slice(0, 4).map(w => w.range));
        finish[2]();
        finish[0]();
        assert.equal(await coverage, 0);
      } else {
        assert.equal(range, windows[1].range);
        throw new Error('YuNet failed');
      }
    }
  }, /YuNet failed/);
  assert.deepEqual(starts, windows.slice(0, 5).map(w => w.range));
  assert.deepEqual(drained.sort(), [0, 1, 2, 3, 4]);
});
