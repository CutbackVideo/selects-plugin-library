const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const panel = readFileSync(__dirname + '/panel.tsx', 'utf8');
const readFunction = (a, b) => vm.runInNewContext('(' + panel.slice(panel.indexOf(a),panel.indexOf(b)).trim() + ')');
const plan = readFunction('function makePlan(', '// End of timing plan');
const author = readFunction('async function authorRecap(', 'export default function Panel(');

for (const album of [['photo'],['tiny-video'],['opener','a','b','c']]) {
 test('appends the filmed Dots walkthrough after the album: ' + album.join(', '), async () => {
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
  const closing=clips.filter(c=>c.endFrame>end);
  assert.equal(closing.length,1);
  const [walkthrough]=closing;
  assert.equal(walkthrough.resourceId,'ui');
  assert.equal(walkthrough.startFrame,end);
  assert.equal(walkthrough.endFrame,end+length);
  assert.equal(walkthrough.withSound,true);
  assert.equal(effects.has(walkthrough.clipId),false);
  assert.ok(clips.some(c=>album.includes(c.resourceId)&&c.endFrame===end));
 });
}
