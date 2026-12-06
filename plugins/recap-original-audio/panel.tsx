// @name 2026 Recap · Original Audio
// @name:ko 2026 리캡 · 인스타 원본 오디오
// @collection visual-highlights
// @icon music
import React from "react";

function makePlan(photos, opening) {
  // First visible frames in the 60 fps reference, including its opening shot.
  const starts = [0,294,324,354,384,414,446,474,504,534,564,595,625,655,684,714,745,776,
                  805,835,865,895,924,955,985,1015,1045,1075,1105,1135,1165,1195,1225,1255];
  const pool = Array.from(new Set(photos));
  if (!pool.length) throw Error("Choose at least one photo.");
  const first = opening || pool[0];
  const others = pool.filter(id => id !== first);
  const slots = starts.length - 1;
  const cycle = pool.includes(first) ? [...others, first] : others;
  const ids = [first];
  for (let i = 0; i < slots; i++) {
    if (others.length >= slots) ids.push(others[Math.round(i * (others.length - 1) / (slots - 1))]);
    else ids.push(cycle[i % cycle.length]);
  }
  let zoom = 1;
  return ids.map((id, i) => {
    // With only one photo, alternate two framings so the cut is still visible.
    zoom = i > 0 && id === ids[i - 1] && zoom === 1 ? 1.16 : 1;
    return {id, start:starts[i], end:starts[i + 1] ?? 1402, zoom};
  });
}
// End of timing plan

const introProgram = `import React from 'react';
import {useCurrentFrame, useVideoConfig} from 'remotion';

export default function WordMatte({data}) {
  const frame = Math.round(useCurrentFrame()*60/useVideoConfig().fps);
  // Opening consonants in the template's original audio, on its 60 fps timeline.
  const words = [
    {text:'AND',frame:23,x:66,y:652,width:377,size:237},
    {text:'WITH',frame:33,x:495,y:652,width:523,size:237},
    {text:'THAT,',frame:50,x:60,y:929,width:956,size:330},
    {text:String(data.year),frame:87,x:49,y:1343,width:981,size:488},
  ];
  const visible = words.filter(word=>frame>=word.frame);
  return <svg viewBox="0 0 1080 1920" width="100%" height="100%" style={{display:'block'}}>
    <defs>
      <g id="recap-letters" fontFamily='"Arial Black","Helvetica Neue",Arial,sans-serif' fontWeight="900">
        {visible.map(word=><text key={word.frame} x={word.x} y={word.y}
          fontSize={word.size} textLength={word.width} lengthAdjust="spacingAndGlyphs">{word.text}</text>)}
      </g>
      <mask id="recap-cutouts" maskUnits="userSpaceOnUse" x="0" y="0" width="1080" height="1920">
        <rect width="1080" height="1920" fill="white"/>
        <use href="#recap-letters" fill="black"/>
      </mask>
    </defs>
    <rect width="1080" height="1920" fill="#070808" mask="url(#recap-cutouts)"/>
    <use href="#recap-letters" fill="#fff8eb" fillOpacity=".10" stroke="#fff9e9" strokeWidth="1.6" strokeOpacity=".28"/>
  </svg>;
}`;

// Source-space reveal on the opening clip. Adjacent pieces share the same round tab.
const puzzleProgram = `
fn tab(depth: f32, across: f32, unit: vec2f) -> bool {
  let p = vec2f(depth, across - 0.5) * unit;
  return (p.x <= 0.105 && abs(p.y) < 0.060) || distance(p,vec2f(0.13,0.0)) < 0.096;
}
fn pieceAt(uv: vec2f) -> u32 {
  let grid = clamp(uv, vec2f(0.00001), vec2f(0.99999)) * vec2f(3.0,4.0);
  let col = i32(grid.x); let row = i32(grid.y); let p = fract(grid);
  let even = (col+row)%2 == 0;
  var x=col; var y=row;
  if (even) {
    if (col>0 && tab(p.x,p.y,vec2f(1.0,1.333))) { x-=1; }
    if (col<2 && tab(1.0-p.x,p.y,vec2f(1.0,1.333))) { x+=1; }
  } else {
    if (row>0 && tab(p.y,p.x,vec2f(1.333,1.0))) { y-=1; }
    if (row<3 && tab(1.0-p.y,p.x,vec2f(1.333,1.0))) { y+=1; }
  }
  return u32(y*3+x);
}
fn effect(uv: vec2f) -> vec4f {
  let source = textureSampleLevel(input0,linearSampler,uv,0.0);
  let v = uniforms.values[0];
  let board = (uv-vec2f(0.5))*v.xy + vec2f(0.5);
  // Four spoken anchors: COMES, TO, AN, END. Between them, individual pieces settle.
  let cues = array<f32,12>(232.0,251.0,218.0,243.0,208.0,257.0,223.0,262.0,235.0,247.0,213.0,239.0);
  let frame = uniforms.clock.z*60.0*v.z;
  let reveal = smoothstep(0.0,5.0,frame-cues[pieceAt(board)]+1.0);
  return source*reveal;
}`;

const titleProgram = `import React from 'react';import {useVideoConfig} from 'remotion';
export default function Title({data}){const {width}=useVideoConfig();return <div style={{position:'absolute',inset:0,display:'flex',alignItems:'center',justifyContent:'center',color:'white',fontFamily:'Arial, sans-serif',fontWeight:700,fontSize:width*.0305,textShadow:'0 1px 3px #0005'}}>{data.title}</div>}`;

async function authorRecap(selects, cfg, planCuts) {
  const project = selects.project(cfg.projectId);
  const inventory = await project.resources();
  const tree = await project.sourceFiles();
  const files = [];
  const visit = nodes => {
    for (const node of nodes) {
      if (node.type === 'dir') visit(node.children);
      else if (cfg.ids.includes(node.resourceId)) files.push(node);
    }
  };
  if ('fileTree' in tree) visit(tree.fileTree);
  else for (const folder of tree.folders) {
    const page = await project.sourceFiles({folder:folder.name});
    if ('fileTree' in page) visit(page.fileTree);
  }
  const album = Array.from(new Set(cfg.ids)).map(id => {
    const resource=inventory.find(r=>r.resourceId===id);
    const file=files.find(f=>f.resourceId===id);
    if (!file?.frameSize?.width || !file.frameSize.height || !resource ||
        !['Image','Video'].includes(resource.type)) throw Error('Choose photos or videos with readable dimensions.');
    if (resource.type==='Video' && !(file.durationSeconds>0)) throw Error('Could not read the length of a selected video.');
    return {id,video:resource.type==='Video',length:file.durationSeconds,...file.frameSize};
  });
  if (!album.length) throw Error('Choose at least one photo or video.');
  const videos = album.filter(item=>item.video);
  const opener = videos.find(item=>item.length>=4.9) ?? videos[0] ?? album[0];
  const montage = opener.video && album.some(item=>!item.video) ? album.filter(item=>item.id!==opener.id) : album;
  const plan = planCuts(montage.map(item=>item.id),opener.id);
  const draft = await project.createDraft({name:'2026 Recap · Original Audio'});
  await draft.setSettings({frameRate:'60/1',frameSize:{width:1080,height:1920}});
  const {fps} = await draft.meta();
  if (fps !== 60) throw Error('The recap requires a 60 fps sequence to preserve its cut frames.');
  const openingEnd = plan[0].end;
  const end = plan[plan.length-1].end;
  await draft.insertGap({seconds:end/fps});
  const fresh = async id => {
    const clips = await draft.clips({trackScope:'all'});
    const clip = clips.find(c=>c.clipId===id);
    if (!clip) throw Error('The placed recap clip is unavailable.');
    return clip;
  };
  const speedFor = (media,frames) => {
    if (!media.video || media.length*fps>=frames) return undefined;
    return {numerator:Math.max(1,Math.floor(media.length*fps)-1),denominator:frames};
  };
  const place = async (media,start,stop,speed) => {
    const previous = new Set((await draft.clips({trackScope:'all'})).map(c=>c.clipId));
    await draft.overlayResource({resource:project.resource(media.id),over:await draft.rangeAtFrames(start,stop),
      withSound:false,...(speed ? {playbackSpeed:speed} : {})});
    const clip = (await draft.clips({trackScope:'all'})).find(c=>!previous.has(c.clipId)&&c.resourceId===media.id&&c.startFrame===start&&c.endFrame===stop);
    if (!clip) throw Error('The source could not cover its beat interval.');
    return clip.clipId;
  };
  const frameSize = (media,w,h) => Math.max(w/media.width,h/media.height);
  const fit = media => Math.min(1080/media.width,1920/media.height);
  const grade = async id => draft.applyEffectPreset({clip:await fresh(id),presetId:'look-bold',parameters:{amount:75}});
  const cover = async (id,media,zoom) => {
    const scale = zoom*frameSize(media,1080,1920)/fit(media);
    if (scale>1.001) await draft.setClipTransform({clip:await fresh(id),scale:{x:scale,y:scale}});
    await grade(id);
  };
  for (const shot of plan) {
    const media=album.find(item=>item.id===shot.id);
    const id=await place(media,shot.start,shot.end,speedFor(media,shot.end-shot.start));
    await cover(id,media,shot.zoom);
  }
  const revealEnd=268;
  // The six windows sit behind the letters. Each is a real, independently playing timeline clip.
  const tileCount=6;
  const sample = (items,count) => Array.from({length:count},(_,i)=>
    items[Math.round(i*(items.length-1)/Math.max(1,count-1))]);
  const photos=album.filter(item=>!item.video);
  const videoCount=Math.min(videos.length,tileCount);
  const movingMedia=videoCount===1 ? [videos[0],videos[0]] : sample(videos,videoCount);
  const tileMedia=[...movingMedia,...sample(photos,Math.min(photos.length,tileCount-movingMedia.length))];
  const tileOrder=[0,4,3,2,5,1];
  for (let i=0;i<tileCount;i++) {
    const media=tileMedia[i%tileMedia.length];
    const width=360,height=576;
    const slot=tileOrder[i];
    const cx=width*(slot%3+.5),cy=320+height*(Math.floor(slot/3)+.5);
    const fill=frameSize(media,width,height);
    const scale=fill/fit(media);
    const id=await place(media,0,revealEnd,speedFor(media,revealEnd));
    await draft.setClipTransform({clip:await fresh(id),scale:{x:scale,y:scale},
      position:{x:(cx-540)/1920*100,y:(960-cy)/1920*100}});
    await draft.applyEffectPreset({clip:await fresh(id),presetId:'effects-mask',parameters:{
      shape:'rectangle',x:0,y:0,width:width/fill/media.width*1080,height:height/fill/media.height*1920,
      rotation:0,roundness:0,feather:0,inverse:false}});
    await grade(id);
  }
  await draft.addMotionGraphic({label:'Recap · spoken word cutouts',tsxCode:cfg.introProgram,
    parameters:{year:2026},editableParameters:[{key:'year',label:'Year',type:'number',defaultValue:2026,min:1000,max:9999,step:1}],
    within:await draft.rangeAtFrames(0,revealEnd)});
  // The reveal and the underlying opener start on the very same source frame and use the same grade.
  const openingSpeed=speedFor(opener,openingEnd);
  const top=await place(opener,0,revealEnd,openingSpeed);
  await cover(top,opener,1);
  const fill=frameSize(opener,1080,1920);
  await draft.addVideoEffect({clip:await fresh(top),label:'Recap · interlocking photo reveal',
    shader:{graph:{schema:'Cutback.ShaderEffect.1',passes:[{id:'puzzle',inputs:['source'],wgsl:cfg.puzzleProgram,
      parameters:[opener.width*fill/1080,opener.height*fill/1920,openingSpeed?openingSpeed.denominator/openingSpeed.numerator:1]}],output:'puzzle'}}});
  await draft.addMotionGraphic({label:'Recap title',tsxCode:cfg.titleProgram,
    parameters:{title:cfg.title},editableParameters:[{key:'title',label:'Title',type:'text',defaultValue:cfg.title}],
    within:await draft.rangeAtFrames(openingEnd,end)});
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
      const script = 'const cfg='+JSON.stringify({projectId,album,title:'my 2026 recap ♡',introProgram,titleProgram,puzzleProgram})+';'+
        'const rows=await selects.project(cfg.projectId).resources();'+
        'const resolve=p=>{const r=rows[p.index];if(!r||r.name!==p.name||r.type!==p.type)throw Error("The project selection changed.");return r.resourceId;};'+
        'return await ('+authorRecap.toString()+')(selects,{...cfg,ids:cfg.album.map(resolve)},'+makePlan.toString()+');';
      const reply = await sdk.runScript({summary:'Create original-audio recap',script,allowCommit:true,timeoutSeconds:120});
      if (!reply?.result?.draftId) throw Error(reply?.error?.message || 'Selects could not save the recap.');
      return {sequenceId:reply.result.draftId};
    };
    apply().then(result => sdk.finishTemplate(result)).catch(error => sdk.finishTemplate({error:error.message}));
  },[run?.runId]);
  return <div>{run ? 'Building the recap…' : 'Choose Recreate in Video templates to select your photos.'}</div>;
}
