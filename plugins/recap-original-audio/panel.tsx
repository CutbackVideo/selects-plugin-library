// @name 2026 Recap · Original Audio
// @name:ko 2026 리캡 · 인스타 원본 오디오
// @collection visual-highlights
// @icon music
import React from "react";

function makePlan(fps, photos, opening) {
  // Each mark is the first visible frame of a cut in the 60 fps reference.
  // The 33 marks were verified against the bass attacks in the original audio.
  const beats = [294,324,354,384,414,446,474,504,534,564,595,625,655,684,714,745,776,
                 805,835,865,895,924,955,985,1015,1045,1075,1105,1135,1165,1195,1225,1255];
  const end = Math.round(1402 * fps / 60);
  const pool = Array.from(new Set(photos));
  if (!Number.isFinite(fps) || fps < 3 || !pool.length) throw Error("Choose at least one photo.");
  const first = opening || pool[0];
  const others = pool.filter(id => id !== first);
  const count = Math.min(others.length, beats.length);
  const starts = [0], ids = [first];
  for (let i = 0; i < count; i++) {
    const fraction = count > 1 ? i / (count - 1) : 0;
    starts.push(Math.round(beats[Math.round(fraction * (beats.length - 1))] * fps / 60));
    ids.push(others[Math.round(fraction * (others.length - 1))]);
  }
  return ids.map((id, i) => ({id, start: starts[i], end: starts[i + 1] ?? end}));
}
// End of timing plan

const titleProgram = `import React from 'react';import {useVideoConfig} from 'remotion';
export default function Title({data}){const {width}=useVideoConfig();return <div style={{position:'absolute',inset:0,display:'flex',alignItems:'center',justifyContent:'center',color:'white',fontFamily:'Arial, sans-serif',fontWeight:700,fontSize:width*.0305,textShadow:'0 1px 3px #0005'}}>{data.title}</div>}`;

async function authorRecap(selects, cfg, planCuts) {
  const project = selects.project(cfg.projectId);
  const inventory = await project.resources();
  const selectedIds = cfg.photos.concat(cfg.opening ? [cfg.opening] : []);
  const tree = await project.sourceFiles();
  const files = [];
  const visit = nodes => {
    for (const node of nodes) {
      if (node.type === 'dir') visit(node.children);
      else if (selectedIds.includes(node.resourceId)) files.push(node);
    }
  };
  if ('fileTree' in tree) visit(tree.fileTree);
  else for (const folder of tree.folders) {
    const page = await project.sourceFiles({folder:folder.name});
    if ('fileTree' in page) visit(page.fileTree);
  }
  const draft = await project.createDraft({name:'2026 Recap · Original Audio'});
  const {fps} = await draft.meta();
  const plan = planCuts(fps, cfg.photos, cfg.opening);
  const end = plan[plan.length - 1].end;
  await draft.insertGap({seconds:end/fps});
  await draft.setFrameSize({width:1080,height:1920});
  for (const shot of plan) {
    const resource = inventory.find(r => r.resourceId === shot.id);
    const media = files.find(r => r.resourceId === shot.id);
    const size = media?.frameSize;
    if (!size?.width || !size.height || !resource) throw Error('Could not read the dimensions of a selected source.');
    if (resource.type !== 'Image' && !(shot.id === cfg.opening && resource.type === 'Video')) throw Error('Choose photos for the montage and an optional video for the opening.');
    const over = await draft.rangeAtFrames(shot.start,shot.end);
    await draft.overlayResource({resource:project.resource(shot.id), over, withSound:false});
    const clips = await draft.clips({trackScope:'all'});
    const clip = clips.find(c => c.resourceId === shot.id && c.startFrame === shot.start && c.endFrame === shot.end);
    if (!clip) throw Error('The source could not cover its beat interval.');
    const fit = Math.min(1080/size.width,1920/size.height);
    const cover = Math.max(1080/size.width,1920/size.height)/fit;
    if (cover > 1.001) await draft.setClipTransform({clip,scale:{x:cover,y:cover}});
  }
  await draft.addMotionGraphic({label:'Recap title',tsxCode:cfg.titleProgram,
    parameters:{title:cfg.title},editableParameters:[{key:'title',label:'Title',type:'text',defaultValue:cfg.title}],
    within:await draft.rangeAtFrames(0,end)});
  const meta = await draft.meta();
  if (meta.durationFrames !== end) throw Error('The finished Draft does not match the original audio length.');
  const saved = await draft.commitAll('Create Instagram beat-synced recap');
  if (!saved.createdDraftId) throw Error('The saved Draft has no ID.');
  return {draftId:saved.createdDraftId, fps, frames:end, shots:plan.length};
}

export default function Panel({sdk,context}) {
  const run = context.template;
  const started = React.useRef(null);
  React.useEffect(() => {
    if (!run?.runId || started.current === run.runId) return;
    started.current = run.runId;
    const apply = async () => {
      const projectId = context.projectId;
      const picked = (run.inputs?.album || []).map(p=>p.resourceId);
      const items = await sdk.call('listProjectResources',projectId);
      const lookup = id => {
        const index = items.findIndex(r => r.resourceId === id);
        if (index < 0) throw Error('A selected source has left this project.');
        return {index,name:items[index].name,type:items[index].type};
      };
      const album = picked.map(lookup);
      const photos = album.filter(row => row.type === 'Image');
      const videos = album.filter(row => row.type === 'Video');
      if (!photos.length) throw Error('Choose at least one photo for the montage.');
      if (videos.length > 1) throw Error('Choose one opening video and photos for the montage.');
      const selection = {photos,opening:videos[0] ?? null};
      const script = 'const cfg='+JSON.stringify({projectId,selection,title:'my 2026 recap ♡',titleProgram})+';'+
        'const rows=await selects.project(cfg.projectId).resources();'+
        'const resolve=p=>{const r=rows[p.index];if(!r||r.name!==p.name||r.type!==p.type)throw Error("The project selection changed.");return r.resourceId;};'+
        'const input={...cfg,photos:cfg.selection.photos.map(resolve),opening:cfg.selection.opening?resolve(cfg.selection.opening):null};'+
        'return await ('+authorRecap.toString()+')(selects,input,'+makePlan.toString()+');';
      const reply = await sdk.runScript({summary:'Create original-audio recap',script,allowCommit:true,timeoutSeconds:120});
      if (!reply?.result?.draftId) throw Error(reply?.error?.message || 'Selects could not save the recap.');
      return {sequenceId:reply.result.draftId};
    };
    apply().then(result => sdk.finishTemplate(result)).catch(error => sdk.finishTemplate({error:error.message}));
  },[run?.runId]);
  return <div>{run ? 'Building the recap…' : 'Choose Recreate in Video templates to select your photos.'}</div>;
}
