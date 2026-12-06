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

const ramp = (value, from, to) => Math.max(0, Math.min(1, (value-from)/(to-from)));
const settle = t => 1-Math.pow(1-t,3);

export default function RecapIntro({data}) {
  const frame = useCurrentFrame();
  const {fps,durationInFrames} = useVideoConfig();
  const t = frame/fps;
  const out = ramp((durationInFrames-frame-1)/fps,0,.34);
  const pen = ramp(t,.10,1.45);
  const sign = ramp(t,1.24,1.78);
  const closing = settle(ramp(t,2.28,3.48));
  const digits = String(data.year).split('');
  const spacing = 106;
  const yearStart = 500-(digits.length-1)*spacing/2;
  const serif = '"Bodoni 72", Didot, "Times New Roman", serif';
  const script = '"Snell Roundhand", "Segoe Script", "Brush Script MT", cursive';
  return <div style={{position:'absolute',left:'7%',width:'86%',top:data.position+'%',transform:'translateY(-50%)',opacity:out}}>
    <svg viewBox="0 0 1000 430" width="100%" style={{display:'block',overflow:'visible'}} aria-label={data.lead+' '+data.year+' '+data.closing}>
      <defs>
        <radialGradient id="paper-shadow"><stop stopColor="#20191a" stopOpacity=".38"/><stop offset=".60" stopColor="#20191a" stopOpacity=".20"/><stop offset="1" stopColor="#20191a" stopOpacity="0"/></radialGradient>
        <clipPath id="signature"><rect x="0" y="0" width={1000*pen} height="145"/></clipPath>
        <clipPath id="year"><rect x="0" y="113" width="1000" height="179"/></clipPath>
        <clipPath id="closing"><rect x="0" y="292" width="1000" height="98"/></clipPath>
      </defs>
      <ellipse cx="500" cy="213" rx="515" ry="238" fill="url(#paper-shadow)" opacity={settle(ramp(t,.1,.9))}/>
      <g fill="#fff9ef" stroke="#362b29" strokeOpacity=".56" strokeWidth="1.3" paintOrder="stroke" textAnchor="middle" style={{filter:'drop-shadow(0px 2px 4px rgba(23,16,19,.48))'}}>
        <g transform="rotate(-4 500 80)" clipPath="url(#signature)">
          <text x="500" y="99" fontFamily={script} fontSize="91">{data.lead}</text>
        </g>
        <g clipPath="url(#year)" fontFamily={serif} fontSize="204">
          {digits.map((digit,i)=>{
            const x = yearStart+i*spacing;
            const rise = settle(ramp(t,1.06+i*.11,1.52+i*.11));
            const last = i===digits.length-1;
            const tick = settle(ramp(t,1.92,2.36));
            const y = 277+168*(1-rise);
            return <g key={i} opacity={rise}>
              {last && <text x={x} y={y-175*tick} opacity={1-tick}>{(Number(digit)+9)%10}</text>}
              <text x={x} y={y+(last?175*(1-tick):0)}>{digit}</text>
            </g>;
          })}
        </g>
        <path d="M704 101 Q730 94 758 95 Q741 96 730 100" fill="none" stroke="#fff9ef" strokeOpacity=".91" strokeWidth="2" strokeLinecap="round" pathLength="1" strokeDasharray="1" strokeDashoffset={1-sign} opacity={sign}/>
        <g clipPath="url(#closing)">
          <text x="500" y={346+46*(1-closing)} opacity={closing} fontFamily={serif} fontStyle="italic" fontSize="63">{data.closing}</text>
        </g>
      </g>
    </svg>
  </div>;
}`;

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
  await draft.setSettings({frameRate:'60/1',frameSize:{width:1080,height:1920}});
  const {fps} = await draft.meta();
  if (fps !== 60) throw Error('The recap requires a 60 fps sequence to preserve its cut frames.');
  const plan = planCuts(cfg.photos, cfg.opening);
  const end = plan[plan.length - 1].end;
  await draft.insertGap({seconds:end/fps});
  const placedClip = async shot => {
    const clips = await draft.clips({trackScope:'all'});
    const clip = clips.find(c => c.resourceId === shot.id && c.startFrame === shot.start && c.endFrame === shot.end);
    if (!clip) throw Error('The source could not cover its beat interval.');
    return clip;
  };
  for (const shot of plan) {
    const resource = inventory.find(r => r.resourceId === shot.id);
    const media = files.find(r => r.resourceId === shot.id);
    const size = media?.frameSize;
    if (!size?.width || !size.height || !resource) throw Error('Could not read the dimensions of a selected source.');
    if (resource.type !== 'Image' && !(shot.id === cfg.opening && resource.type === 'Video')) throw Error('Choose photos for the montage and an optional video for the opening.');
    const over = await draft.rangeAtFrames(shot.start,shot.end);
    await draft.overlayResource({resource:project.resource(shot.id), over, withSound:false});
    const fit = Math.min(1080/size.width,1920/size.height);
    const cover = shot.zoom * Math.max(1080/size.width,1920/size.height)/fit;
    if (cover > 1.001) await draft.setClipTransform({clip:await placedClip(shot),scale:{x:cover,y:cover}});
    await draft.applyEffectPreset({
      clip: await placedClip(shot),
      presetId: 'look-bold',
      parameters: {amount: 75},
    });
  }
  const openingEnd = plan[0].end;
  const intro = {lead:'And with that,',year:2026,closing:'comes to a close.',position:22};
  await draft.addMotionGraphic({label:'Recap intro · Year in ink',tsxCode:cfg.introProgram,
    parameters:intro,editableParameters:[
      {key:'lead',label:'Opening line',type:'text',defaultValue:intro.lead},
      {key:'year',label:'Year',type:'number',defaultValue:intro.year,min:1000,max:9999,step:1},
      {key:'closing',label:'Closing line',type:'text',defaultValue:intro.closing},
      {key:'position',label:'Vertical position (%)',type:'number',defaultValue:intro.position,min:18,max:78,step:1},
    ],
    within:await draft.rangeAtFrames(0,openingEnd)});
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
      const photos = album.filter(row => row.type === 'Image');
      const videos = album.filter(row => row.type === 'Video');
      if (!photos.length) throw Error('Choose at least one photo for the montage.');
      if (videos.length > 1) throw Error('Choose one opening video and photos for the montage.');
      const selection = {photos,opening:videos[0] ?? null};
      const script = 'const cfg='+JSON.stringify({projectId,selection,title:'my 2026 recap ♡',introProgram,titleProgram})+';'+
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
