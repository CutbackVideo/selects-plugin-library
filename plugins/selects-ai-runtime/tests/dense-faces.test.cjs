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

test('shot detection ignores overlap, brightness flashes and local occlusion on a trimmed editing clock', () => {
  const { shotBoundaries } = require('../lib/shot-boundaries.cjs');
  const { observe, starts } = shotBoundaries(10, 25, 10);
  const w = 64, h = 36;
  const picture = (fn) => Buffer.from(Array.from({length: w * h * 3},
    (_, i) => fn(Math.floor(i / 3) % w, Math.floor(i / (3 * w)))));
  const base = (x, y) => x < w / 2 ? 20 + (y % 10) : 140 + (y % 10);
  const one = picture(base);
  const flash = picture((x,y) => base(x,y) + 80);
  const occluded = picture((x,y) => x > 16 && x < 32 && y > 12 && y < 25 ? 210 : base(x,y));
  const two = picture((x,y) => 180 - base(x,y));
  [one, flash, one, occluded, one, two, two].forEach((im, i) => {
    const time = 10 + i / 25;
    observe(im,w,h,time);
    observe(two,w,h,time);
  });
  assert.deepEqual(starts,[5]);
});

test('recognizes a widespread color cut at its original editing frame', () => {
  const { shotBoundaries } = require('../lib/shot-boundaries.cjs');
  const { observe, starts } = shotBoundaries(4, 24, 12);
  const red = Buffer.alloc(64 * 36 * 3);
  const blue = Buffer.alloc(red.length);
  for (let i = 0; i < red.length; i += 3) {
    red[i] = 160;
    blue[i + 2] = 160;
  }
  for (let i = 0; i < 10; i++) {
    const frame = i < 5 ? red : blue;
    observe(frame, 64, 36, 4 + i / 24);
    observe(frame, 64, 36, 4 + i / 24);
  }
  assert.deepEqual(starts, [5]);
});

test('same-position faces in different shots require independent portrait evidence', async () => {
  const { analyzeFaces } = require('../lib/analyze-faces.cjs');
  const fps=24, frameCount=24, startSeconds=.25;
  const input={analysis:{fps,frameCount},sourceRange:{startSeconds,endSeconds:startSeconds+1}};
  const samples=Array.from({length: frameCount},(_,index)=>({
    index,sourceTimeSeconds:startSeconds+index/fps,faces:[face(8,8,8,.99)],
  }));
  const actual=await analyzeFaces(input,{
    shotStarts:[8,16],signal:new AbortController().signal,progress:()=>{},
    detect:async()=>({model:{},frameSize:{width:32,height:32},samples}),
    pictureAt:async frame=>{
      const value=frame>=8 && frame<16 ? [0,1] : [1,0];
      return {alignedFace:()=>value,signature:()=>Float32Array.from(value),portrait:async()=>undefined};
    },embed:async x=>x,
  });
  assert.deepEqual(actual.shotStarts,[8,16]);
  assert.deepEqual(actual.appearances.map(({first,boxes,person})=>[first,boxes.length,person]),
    [[0,8,0],[8,8,1],[16,8,0]]);
});

test('interpolates only mutually matched face measurements and preserves supplemental status', () => {
  const { interpolateFaces } = require('../lib/native-face-window.cjs');
  const primary = { box: [.1,.1,.3,.4], landmarks: [{x:10,y:20}], score:.85, coverageOnly:false };
  const guard = { ...primary, coverageOnly:true };
  const moved = { ...primary, box:[.12,.12,.32,.42], landmarks:[{x:12,y:22}], score:.95 };
  assert.deepEqual(interpolateFaces([primary],[{...moved,coverageOnly:true}],.5),[]);
  assert.deepEqual(interpolateFaces([primary],[],.5),[]);
  const rows = interpolateFaces([primary,guard],[moved,{...moved,coverageOnly:true}],.5);
  assert.equal(rows.length,2);
  for (const row of rows) {
    assert.ok(Math.abs(row.box[0]-.11)<1e-6);
    assert.deepEqual(row.landmarks,[{x:11,y:21}]);
  }
  assert.equal(rows[0].coverageOnly,false);
  assert.equal(rows[1].coverageOnly,true);
  assert.equal(interpolateFaces([primary,{...primary,box:[.11,.1,.31,.4]}],[moved],.5).length,1);
});

test('adaptive sampling measures changing interiors and preserves source times and cut boundaries', async () => {
  const { adaptiveSamples } = require('../lib/native-face-window.cjs');
  const face = { box: [.1,.1,.3,.3], score: .9, coverageOnly: false, landmarks: [] };
  async function sample(counts, cut) {
    const measured = [];
    const { samples, consume } = adaptiveSamples(async index => {
      measured.push(index);
      return counts[index] ? [face] : [];
    }, f => f, (a, b) => a < cut && b >= cut);
    for (let i = 0; i < counts.length; i++) {
      await consume({ index: i, sourceTimeSeconds: i / 30, rgb: i }, i === counts.length - 1);
    }
    assert.deepEqual(samples.map(s => s.sourceTimeSeconds), counts.map((_, i) => i / 30));
    return { measured, counts: samples.map(s => s.faces.length) };
  }
  assert.deepEqual(await sample([1,1,1,1,1,1], Infinity), { measured: [0,4,5], counts: [1,1,1,1,1,1] });
  assert.deepEqual(await sample([1,1,1,0,0], Infinity), { measured: [0,4,2,3], counts: [1,1,1,0,0] });
  assert.deepEqual(await sample([1,1,0,1,1], 2/30), { measured: [0,2,1,4,3], counts: [1,1,0,1,1] });
});

test('keeps the displayed face at a window boundary and through the verified stream end', async () => {
  const { analyzeFaces } = require('../lib/analyze-faces.cjs');
  const pts = [...Array.from({length: 49}, (_, i) => i / 10), 4.84, 5.04];
  const input = { analysis: { fps: 10, frameCount: 54 }, sourceRange: { startSeconds: 0, endSeconds: 5.4 } };
  const calls = [];
  const callbacks = {
    detect: async range => {
      calls.push(range.startSeconds);
      const samples = pts.filter(t => range.startSeconds <= t && t < range.endSeconds)
        .map((t, index) => ({ index, sourceTimeSeconds: t, faces: [face(t === 4.84 ? 3 : 8, 8, 8, .9)] }));
      return { samples, model: {}, frameSize: {width: 32,height: 32}, lastPicture: {time: 5.04, end: 5.4} };
    },
    pictureAt: async () => null, progress: () => {}, track: async () => null, signal: new AbortController().signal,
  };
  const result = await analyzeFaces(input, callbacks);
  assert.ok(calls[1] <= 4.84);
  assert.equal(result.observedFaceBoxes[50][0][0], 3/32);
  assert.equal(result.observedFaceBoxes[53][0][0], 8/32);
  await assert.rejects(analyzeFaces({...input, analysis:{fps:10,frameCount:55}}, callbacks), /Missing source frame/);
});

test('weak face crop measurements must agree at both scales without a competing face', async () => {
  const { detectFaceInCrop } = require('../lib/face-gap-crop.cjs');
  const size = { width: 100, height: 100 }, box = [.45,.45,.55,.55];
  const pixels = Buffer.alloc(100*100*3);
  const face = (a,b) => ({ box:[a,a,b,b], score:.44, landmarks:[{x:64,y:64}] });
  const first = face(.375,.625), second = face(5/12,7/12);
  async function measure(rows) {
    return detectFaceInCrop(pixels, size, {width:200,height:200}, box, async () => rows.shift());
  }
  assert.equal(await measure([[first], []]), undefined);
  assert.equal(await measure([[first],[second,second]]), undefined);
  const confirmed = await measure([[first],[second]]);
  assert.deepEqual(confirmed.box, box);
  assert.deepEqual(confirmed.landmarks, [{x:100,y:100}]);
});
