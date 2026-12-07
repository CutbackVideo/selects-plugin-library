// @name 2026 Recap · Original Audio
// @name:ko 2026 리캡 · 인스타 원본 오디오
// @collection visual-highlights
// @icon music
import React from "react";

function makePlan(photos, opening, motion = []) {
  // First visible frames in the 60 fps reference, including its opening shot.
  const starts = [0,294,324,354,384,414,446,474,504,534,564,595,625,655,684,714,745,776,
                  805,835,865,895,924,955,985,1015,1045,1075,1105,1135,1165,1195,1225,1255];
  const pool = Array.from(new Set(photos));
  if (!pool.length && !opening) throw Error("Choose at least one photo.");
  const first = opening || pool[0];
  const others = pool.filter(id => id !== first);
  const slots = starts.length - 1;
  const cycle = pool.includes(first) ? [...others, first] : others;
  // Leave the longer final beat for a still. Space motion through the body even if ZIP names cluster.
  const moving = motion.slice(0, Math.max(4, slots - pool.length));
  const motionSlots = new Map(moving.map((id, index) =>
    [moving.length > slots / 2 ? Math.floor(index * (slots - 1) / moving.length) : Math.round((index + 1) * (slots - 1) / (moving.length + 1)), id]));
  const fill = others.length >= slots - moving.length ? others : cycle.length ? cycle : [first];
  const stillSlots = slots - moving.length;
  const ids = [first];
  let still = 0;
  for (let i = 0; i < slots; i++) {
    if (motionSlots.has(i)) ids.push(motionSlots.get(i));
    else {
      const index = fill.length > stillSlots ? Math.round(still * (fill.length - 1) / (stillSlots - 1)) : still % fill.length;
      ids.push(fill[index]);
      still++;
    }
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
  const localFrame=useCurrentFrame();
  const {fps,durationInFrames}=useVideoConfig();
  const frame=Math.round(localFrame*60/fps);
  const remaining=Math.min(1,Math.max(0,(durationInFrames-1-localFrame)/(fps*.25)));
  const opacity=remaining*remaining*(3-2*remaining);
  // Opening consonants in the template's original audio, on its 60 fps timeline.
  const words = [
    {text:'AND',frame:23,x:66,y:652,width:377,size:237},
    {text:'WITH',frame:33,x:495,y:652,width:523,size:237},
    {text:'THAT,',frame:50,x:60,y:929,width:956,size:330},
  ];
  const visible = words.filter(word=>frame>=word.frame);
  const year=String(data.year);
  const yearCues=[87,101,129,148]; // two / thousand / twenty / six
  return <svg viewBox="0 0 1080 1920" width="100%" height="100%" style={{display:'block',opacity}}>
    <defs>
      <g id="recap-letters" fontFamily='"Arial Black","Helvetica Neue",Arial,sans-serif' fontWeight="900">
        {visible.map(word=><text key={word.frame} x={word.x} y={word.y}
          fontSize={word.size} textLength={word.width} lengthAdjust="spacingAndGlyphs">{word.text}</text>)}
        {yearCues.map((cue,i)=>{
          if(frame<cue) return null;
          const x=168+i*248;
          const remaining=Math.pow(1-Math.min(1,(frame-cue)/11),3);
          const scale=1+.14*remaining;
          return <g key={cue} transform={'translate('+x+' '+(1190+28*remaining)+') scale('+scale+') translate('+(-x)+' -1190)'}>
            <text x={x} y="1390" textAnchor="middle" fontSize="540" textLength="237" lengthAdjust="spacingAndGlyphs">{year[i]}</text>
          </g>;
        })}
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

const titleProgram = `import React from 'react';import {useVideoConfig} from 'remotion';
export default function Title({data}) {
  const {width}=useVideoConfig();
  return <div style={{position:'absolute',inset:0,display:'flex',alignItems:'center',justifyContent:'center',color:'white',fontFamily:'Arial, sans-serif',fontWeight:700,fontSize:width*.030,textShadow:'0 1px 3px #0005'}}>
    <span>{data.title.split('🤍').map((text,i)=><React.Fragment key={i}>
      {i>0 && <svg viewBox="0 0 24 24" width="1em" height="1em" style={{verticalAlign:'-.14em',filter:'drop-shadow(0 1px 1px #0005)'}}>
        <path fill="currentColor" d="M12 22C10.3 20.4 1 13.5 1 7.4 1 1.3 8.4-.6 12 5.2 15.6-.6 23 1.3 23 7.4 23 13.5 13.7 20.4 12 22Z"/>
      </svg>}
      {text}
    </React.Fragment>)}</span>
  </div>;
}`;

async function sourceFiles(project) {
  const tree = await project.sourceFiles();
  const files = [];
  const visit = nodes => {
    for (const node of nodes) {
      if (node.type === 'dir') visit(node.children);
      else files.push({...node,path:node.path?.split(String.fromCharCode(92)).join('/')});
    }
  };
  if ('fileTree' in tree) visit(tree.fileTree);
  else for (const folder of tree.folders) {
    const page = await project.sourceFiles({folder:folder.name});
    if ('fileTree' in page) visit(page.fileTree);
  }
  return files;
}

async function registerBundledMedia(selects,projectId,listFiles) {
  const project=selects.project(projectId);
  const home=(await selects.files.environment()).homedir.split(String.fromCharCode(92)).join('/');
  const assets=home+'/.selects/skills/recap-original-audio/assets/';
  const soundtrackPath=assets+'music/2026-recap-original.m4a';
  const endingPath=assets+'ending/share-controls.mp4';
  const files=await listFiles(project);
  const paths=[soundtrackPath,endingPath].filter(path=>!files.some(file=>file.path===path));
  if (paths.length) await project.importFiles({paths});
  return {soundtrackPath,endingPath};
}

async function authorRecap(selects, cfg, planCuts, listFiles) {
  const project = selects.project(cfg.projectId);
  const inventory = await project.resources();
  const files = await listFiles(project);
  const soundtrack=files.find(file=>file.type==='audio' && file.path===cfg.soundtrackPath);
  if (!soundtrack) throw Error('Could not open the bundled 2026 Recap soundtrack.');
  const ending=files.find(file=>file.path===cfg.endingPath);
  if (!(ending?.durationSeconds>0)) throw Error('Could not open the bundled Dots ending.');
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
  const stills = album.filter(item=>!item.video);
  const motion = stills.length ? videos.filter(item=>item.id!==opener.id).map(item=>item.id) : [];
  const plan = planCuts((stills.length ? stills : album).map(item=>item.id),opener.id,motion);
  const draft = await project.createDraft({name:'2026 Recap · Original Audio'});
  await draft.setSettings({frameRate:'60/1',frameSize:{width:1080,height:1920}});
  const {fps} = await draft.meta();
  if (fps !== 60) throw Error('The recap requires a 60 fps sequence to preserve its cut frames.');
  const openingEnd = plan[0].end;
  const end = plan[plan.length-1].end;
  const finalFrame=end+Math.round(ending.durationSeconds*fps);
  await draft.insertGap({seconds:finalFrame/fps});
  await draft.fillResource({resource:project.resource(soundtrack.resourceId),only:'sound',over:await draft.rangeAtFrames(0,end)});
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
  const place = async (media,start,stop,speed,withSound=false) => {
    const previous = new Set((await draft.clips({trackScope:'all'})).map(c=>c.clipId));
    await draft.overlayResource({resource:project.resource(media.id),over:await draft.rangeAtFrames(start,stop),
      withSound,...(speed ? {playbackSpeed:speed} : {})});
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
  const placeShot = async (shot, start, stop) => {
    const media=album.find(item=>item.id===shot.id);
    const id=await place(media,start,stop,speedFor(media,shot.end-shot.start));
    await cover(id,media,shot.zoom);
  };
  for (const shot of plan) await placeShot(shot,shot.start,shot.end);
  // End each album layer on the closing narration. Its letters then show the same full-frame opener beneath.
  const swapFrames=[208,220,232,242,251,258];
  // The six windows sit behind the letters. Each is a real, independently playing timeline clip.
  const tileCount=swapFrames.length;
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
    const stop=swapFrames[i];
    const id=await place(media,0,stop,speedFor(media,stop));
    await draft.setClipTransform({clip:await fresh(id),scale:{x:scale,y:scale},
      position:{x:(cx-540)/1920*100,y:(960-cy)/1920*100}});
    await draft.applyEffectPreset({clip:await fresh(id),presetId:'effects-mask',parameters:{
      shape:'rectangle',x:0,y:0,width:width/fill/media.width*1080,height:height/fill/media.height*1920,
      rotation:0,roundness:0,feather:0,inverse:false}});
    await grade(id);
  }
  await draft.addMotionGraphic({label:'Recap · spoken word cutouts',tsxCode:cfg.introProgram,
    parameters:{year:2026},editableParameters:[{key:'year',label:'Year',type:'number',defaultValue:2026,min:1000,max:9999,step:1}],
    within:await draft.rangeAtFrames(0,openingEnd-12)});
  await draft.addMotionGraphic({label:'Recap title',tsxCode:cfg.titleProgram,
    parameters:{title:cfg.title},editableParameters:[{key:'title',label:'Title',type:'text',defaultValue:cfg.title}],
    within:await draft.rangeAtFrames(openingEnd,end)});
  // Replay the same album cuts behind the sharing controls, with the original crop and rate.
  for (const shot of plan.slice(1)) {
    const start=end+shot.start-openingEnd;
    if (start>=finalFrame) break;
    await placeShot(shot,start,Math.min(finalFrame,end+shot.end-openingEnd));
  }
  const controls=await place({id:ending.resourceId},end,finalFrame,undefined,true);
  await draft.applyEffectPreset({clip:await fresh(controls),presetId:'effects-chroma-key',
    parameters:{keyColor:'#ff00ff',tolerance:0.40,softness:0.14,spill:0}});
  const meta = await draft.meta();
  if (meta.durationFrames !== finalFrame) throw Error('The finished Draft does not include the complete Dots ending.');
  const saved = await draft.commitAll('Create Instagram beat-synced recap');
  if (!saved.createdDraftId) throw Error('The saved Draft has no ID.');
  return {draftId:saved.createdDraftId, fps, frames:finalFrame, shots:plan.length};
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
      const media=await sdk.runScript({summary:'Open the Recap soundtrack and Dots ending',allowCommit:true,timeoutSeconds:120,
        script:'return await ('+registerBundledMedia.toString()+')(selects,'+JSON.stringify(projectId)+','+sourceFiles.toString()+');'});
      if (!media?.result?.soundtrackPath || !media.result.endingPath) throw Error(media?.error?.message || 'Could not import the bundled Recap media.');
      const items = await sdk.call('listProjectResources',projectId);
      const lookup = id => {
        const index = items.findIndex(r => r.resourceId === id);
        if (index < 0) throw Error('A selected source has left this project.');
        return {index,name:items[index].name,type:items[index].type};
      };
      const album = picked.map(lookup);
      const script = 'const cfg='+JSON.stringify({projectId,album,...media.result,title:'2026 recap audio is here 🤍',introProgram,titleProgram})+';'+
        'const rows=await selects.project(cfg.projectId).resources();'+
        'const resolve=p=>{const r=rows[p.index];if(!r||r.name!==p.name||r.type!==p.type)throw Error("The project selection changed.");return r.resourceId;};'+
        'return await ('+authorRecap.toString()+')(selects,{...cfg,ids:cfg.album.map(resolve)},'+makePlan.toString()+','+sourceFiles.toString()+');';
      const reply = await sdk.runScript({summary:'Create original-audio recap',script,allowCommit:true,timeoutSeconds:120});
      if (!reply?.result?.draftId) throw Error(reply?.error?.message || 'Selects could not save the recap.');
      return {sequenceId:reply.result.draftId};
    };
    apply().then(result => sdk.finishTemplate(result)).catch(error => sdk.finishTemplate({error:error.message}));
  },[run?.runId]);
  return <div>{run ? 'Building the recap…' : 'Choose Recreate in Video templates to select your photos.'}</div>;
}
