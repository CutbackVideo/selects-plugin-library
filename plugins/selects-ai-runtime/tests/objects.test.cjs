'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { YOLOX_INPUT_SIZE, YOLOX_PAD_VALUE, COCO_CLASSES, rgbToYoloxBlob, overlap } = require('../lib/yolox-decode.cjs');
const { linkObjects, MIN_SAMPLES } = require('../lib/object-tracks.cjs');
const { objectParameters } = require('../tasks/objects-detect.cjs');
const runtime = require('../runtime.json');
const { MODELS } = require('../lib/runtime-assets.cjs');

test('objects.detect pins one model in the descriptor, the download list and the task', () => {
  const task = runtime.tasks['objects.detect'];
  assert.equal(task.sha256, MODELS['objects.detect'].sha256);
  assert.equal(task.sha256, require('../tasks/objects-detect.cjs').YOLOX_MODEL_SHA256);
  assert.match(MODELS['objects.detect'].url, /^https:\/\//);
  assert.equal(COCO_CLASSES.length, 80);
});

test('the YOLOX tensor holds the picture scaled to fit and grey padding below it', () => {
  const width = 1280, height = 720;
  const { data, ratio } = rgbToYoloxBlob(Buffer.alloc(width * height * 3, 200), width, height);
  const plane = YOLOX_INPUT_SIZE * YOLOX_INPUT_SIZE;
  assert.equal(data.length, 3 * plane);
  assert.equal(ratio, YOLOX_INPUT_SIZE / width);
  assert.equal(data[0], 200);
  assert.equal(data[plane - 1], YOLOX_PAD_VALUE);
  assert.throws(() => rgbToYoloxBlob(Buffer.alloc(10), width, height), /Invalid RGB frame/);
});

test('overlap is intersection over union of two boxes', () => {
  const a = { xmin: 0, ymin: 0, xmax: 10, ymax: 10 };
  assert.equal(overlap(a, a), 1);
  assert.equal(overlap(a, { xmin: 20, ymin: 20, xmax: 30, ymax: 30 }), 0);
  assert.ok(Math.abs(overlap(a, { xmin: 5, ymin: 0, xmax: 15, ymax: 10 }) - 1 / 3) < 1e-9);
});

test('an object seen at the same place on consecutive samples is one numbered track', () => {
  const box = (x) => ({ xmin: x, ymin: 100, xmax: x + 200, ymax: 300 });
  const samples = Array.from({ length: MIN_SAMPLES + 2 }, (_, i) => ({
    index: i, sourceTimeSeconds: i * 0.5,
    objects: [{ class: 'car', score: 0.9, box: box(100 + i * 10) }, ...(i === 0 ? [{ class: 'dog', score: 0.9, box: box(900) }] : [])],
  }));
  const linked = linkObjects(samples, { startScore: 0.5 });
  assert.equal(linked.tracks.length, 1);
  assert.equal(linked.tracks[0].class, 'car');
  assert.equal(linked.tracks[0].sampleCount, samples.length);
  // The dog seen once is no track, and leaves the samples with it.
  assert.ok(linked.samples.every((sample) => sample.objects.length === 1 && sample.objects[0].trackId === linked.tracks[0].trackId));
});

test('objects.detect takes the face sampling parameters with its own defaults', () => {
  const request = { task: 'objects.detect', input: { sourceRange: { startSeconds: 0, endSeconds: 4 } } };
  const parameters = objectParameters(request);
  assert.ok(parameters.sampleEverySeconds > 0);
  assert.ok(parameters.scoreThreshold >= 0 && parameters.scoreThreshold <= 1);
});
