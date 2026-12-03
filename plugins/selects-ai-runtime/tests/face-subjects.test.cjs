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
