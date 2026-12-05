'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {gunzipSync} = require('node:zlib');
const {mkdtemp, readFile, rm} = require('node:fs/promises');
const path = require('node:path');
const {tmpdir} = require('node:os');
const {writeFacePages} = require('../lib/face-analysis-pages.cjs');
const {encodeDetectionPage, decodeDetectionPage} = require('../lib/face-detection-columns.cjs');
const {faceDetectionPages} = require('../lib/face-detection-pages.cjs');

test('analysis pages hash the original UTF-8 records and store only gzip payloads', async () => {
  const box = [0.1234567890123456,0,1,1];
  const frames = Array.from({length:8500}, () => [box]);
  const seen = new Map();
  const index = await writeFacePages({frames:frames.length, fps:60, observedFaceBoxes:frames, appearances:[]}, async (name, bytes) => {
    const json = gunzipSync(bytes);
    const digest = createHash('sha256').update(json).digest('hex');
    assert.equal(name, 'pages/'+digest+'.json.gz');
    assert.ok(json.length <= 256*1024);
    assert.ok(!seen.has(digest));
    seen.set(digest, JSON.parse(json));
  }, new AbortController().signal);
  assert.equal(index.format, 'selects-face-pages-1+gzip');
  assert.ok(index.pages.length > 1);
  assert.deepEqual(index.pages.flatMap(key => seen.get(key)), frames.map(boxes=>['observedFaceBoxes','frame',boxes]));
});

test('scratch pages replay their original measurements across window boundaries', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'face-page-test-'));
  try {
    const pages = faceDetectionPages(dir, 2, new AbortController().signal);
    const face = {box:{xmin:2,ymin:2,xmax:7,ymax:9},score:0.9023456789012345};
    const faces = [[face],[]], coverage = [[[0.2,0.2,0.7,0.9]],[]];
    await pages.write(0, faces, coverage);
    await pages.write(2,[[],[face]],[[],[]]);
    const data = gunzipSync(await readFile(path.join(dir,'landmarks-0.bin.gz')));
    assert.deepEqual(decodeDetectionPage(data),{faces,coverage});
    assert.deepEqual(await pages.at(3),[face]);
    assert.deepEqual(await pages.at(0),[face]);
    assert.deepEqual((await pages.shot(0,3,10,10)).coverage,[...coverage,[]]);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('the binary scratch page reproduces the legacy JSON bytes for mixed and optional fields', () => {
  const sample = {
    faces: [[{box:{xmin:1e-20,ymin:0,xmax:4294967297,ymax:0.9999999999999999},
      score:Number.MIN_VALUE, landmarks: [{y:2.25, x:1.125}, {x:2.75, y:1.5}],
      extra: {score:"0", optional:undefined, label:"얼굴"}, visible:true}], []],
    coverage: [[{score:0.17000000000000004,box:[-0,0.3333333333333333,1,1]},
      {box:[0.0000001,0.5,1,1],score:0}], [null, false, NaN, undefined]]
  };
  for (const page of [sample, {faces:[],coverage:[]}, {faces:[[],[]],coverage:[[],[]]}]) {
    assert.equal(JSON.stringify(decodeDetectionPage(encodeDetectionPage(page))), JSON.stringify(page));
  }
});
