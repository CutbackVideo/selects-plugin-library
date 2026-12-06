const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const panel = readFileSync(__dirname + '/panel.tsx', 'utf8');
const readFunction = (a, b) => vm.runInNewContext('(' + panel.slice(panel.indexOf(a),panel.indexOf(b)).trim() + ')');
const plan = readFunction('function makePlan(', '// End of timing plan');
const author = readFunction('async function authorRecap(', 'export default function Panel(');

for (const album of [['photo'],['tiny-video'],['opener','a','b','c']]) {
 test('ends with a replay of this album: ' + album.join(', '), async () => {
  const end = 1402, length = 564;
  const clips = [], effects = new Map();
  const resources = album.map(id => ({resourceId:id, type:/video|opener/.test(id)?'Video':'Image'}));
  const files = resources.map(r => ({...r, frameSize:{width:1280,height:720}, durationSeconds:r.resourceId==='tiny-video'?.2:6}));
  files.push({type:'audio',path:'music',resourceId:'music'},{type:'video',path:'ui',resourceId:'ui',durationSeconds:length/60});
  const draft = {
   setSettings(){},meta(){return {fps:60,durationFrames:end+length}},insertGap(){},fillResource(){},
   addMotionGraphic(){},commitAll(){return {createdDraftId:'saved'}},setClipTransform(){},
   rangeAtFrames:(start,end)=>({start,end}),clips:()=>clips,
   overlayResource({resource,over,playbackSpeed,withSound}) {clips.push({clipId:String(clips.length),resourceId:resource,startFrame:over.start,endFrame:over.end,playbackSpeed,withSound})},
   applyEffectPreset({clip,presetId,parameters}){effects.set(clip.clipId,{presetId,parameters})},
  };
  const project={resources:()=>resources,createDraft:()=>draft,resource:id=>id};
  await author({project:()=>project},{ids:album,soundtrackPath:'music',endingPath:'ui'},plan,()=>files);
  const replay=clips.filter(c=>c.startFrame>=end && album.includes(c.resourceId));
  assert.ok(replay.length>0,'Every ending needs the current album underneath the UI');
  for (let i=0;i<length;i++) {
   const clip=replay.find(c=>c.startFrame<=end+i && c.endFrame>end+i);
   const original=clips.find(c=>c.startFrame<=294+i && c.endFrame>294+i && album.includes(c.resourceId));
   assert.equal(clip?.resourceId,original.resourceId);
   assert.equal(clip.startFrame-end,original.startFrame-294);
   assert.deepEqual(clip.playbackSpeed,original.playbackSpeed);
   assert.equal(clip.withSound,false);
  }
  const ui=clips.find(c=>c.resourceId==='ui');
  assert.equal(clips.at(-1),ui);
  assert.equal(ui.withSound,true);
  assert.equal(effects.get(ui.clipId)?.presetId,'effects-chroma-key');
 });
}
