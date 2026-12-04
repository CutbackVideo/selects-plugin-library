const {test}=require('node:test');
const assert=require('node:assert/strict');
const {matchFaceSubjects}=require('../lib/match-face-subjects.cjs');
const thumbnailFeature=btoa(String.fromCharCode(...Array.from({length:256},(_,i)=>(i*i+37*i)%255)));
test('reuses a subject for a unique portrait across clips and rejects ambiguous people',()=>{
 const ref={thumbnailFeature,subjectKey:crypto.randomUUID()};
 const one=[{person:3,thumbnailFeature},{person:3}];
 matchFaceSubjects(one,[ref]);
 assert.deepEqual(one.map(f=>f.subjectKey),[ref.subjectKey,ref.subjectKey]);
 const two=[{person:4,thumbnailFeature},{person:5,thumbnailFeature}];
 matchFaceSubjects(two,[ref]);
 assert.notEqual(two[0].subjectKey,two[1].subjectKey);
 assert.ok(two.every(f=>f.subjectKey!==ref.subjectKey));
});

test('batch portrait seeks return the original picture for ambiguity and incomplete decoder output', async () => {
  const { readSeekPortraits, seekIndex } = require('../lib/portrait-seek-frames.cjs');
  const video = { rotation: 0, formatStartTime: 0, timestampOriginSeconds: 0,
    timeBase: '1/1000', framePts: [0, 40, 80, 120], frameTimes: [0, .04, .08, .12] };
  assert.equal(seekIndex(.0405, video), undefined);
  assert.equal(seekIndex(.020, video), 1);
  assert.equal(seekIndex(.04, {...video, framePts: [0,40,40,80]}), undefined);
  const requests = [], fallbacks = [], signal = new AbortController().signal;
  const input = {sourceRange:{startSeconds:0},analysis:{fps:50}};
  const decode = async function* (_, indices) {
    requests.push(indices);
    yield [0, 'decoded0'];
    yield [1, 'decoded1'];
  };
  const output = [];
  for await (const row of readSeekPortraits([0,1,2,3,4], [{video}], input, decode,
    async f => { fallbacks.push(f); return 'single'+f; }, signal)) output.push(row);
  assert.deepEqual(requests, [[0,1,2]]);
  assert.deepEqual(fallbacks, [3,4]);
  assert.deepEqual(output, [[0,'decoded0'],[1,'decoded1'],[2,'decoded1'],[3,'single3'],[4,'single4']]);
});
