const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {performance} = require('node:perf_hooks');

async function main() {
  const [before,after,configPath,source,dir]=process.argv.slice(2).map(v=>path.resolve(v));
  const config=JSON.parse(fs.readFileSync(configPath));
  const runs=[];
  const input={source:{kind:'video',path:source},sourceRange:{startSeconds:0,endSeconds:8},analysis:{fps:24,frameCount:192}};
  let baseline;
  const detectionBaseline=[];
  let windows;
  function instrument(root) {
    const file=require.resolve(root+'/tasks/faces-detect.cjs'), original=require(file).runFaces;
    require(file).runFaces=async ctx=>{
      const result=await original(ctx);
      const doc=JSON.parse(fs.readFileSync(path.join(ctx.outputDir,'faces.json')));
      if(!detectionBaseline[windows.length]) detectionBaseline[windows.length]=doc;
      else assert.deepEqual(doc,detectionBaseline[windows.length],'raw face boxes, landmarks and coverage');
      windows.push(result.metrics);
      return result;
    };
    return require(root+'/tasks/faces-analyze.cjs').analyze;
  }
  const implementations={before:instrument(before),after:instrument(after)};
  for(const variant of ['before','after','after','before','before','after']) {
    windows=[];
    const start=performance.now();
    const analysis=await implementations[variant]({task:'faces.analyze',input},config,dir,new AbortController().signal,()=>{});
    const ms=performance.now()-start;
    const normalized={...analysis,appearances:analysis.appearances.map(({subjectKey,...x})=>x)};
    if(!baseline) baseline=normalized; else assert.deepEqual(normalized,baseline,'complete face analysis');
    assert.ok(analysis.appearances.length,'Fixture must have a tracked face');
    const row={variant,total:Math.round(ms),detection:0,preprocess:0,appearances:analysis.appearances.length};
    for(const w of windows){row.detection+=Math.round(w.elapsedMilliseconds);row.preprocess+=Math.round(w.stageTimings.stages.faceInput.milliseconds);}
    runs.push(row);console.log(JSON.stringify(row));
  }
  function median(label,metric) {const xs=runs.filter(r=>r.variant===label).map(r=>r[metric]).sort((a,b)=>a-b);return xs[1];}
  console.log('MEDIANS',process.platform,os.arch(),os.cpus()[0].model,JSON.stringify(Object.fromEntries(['total','detection','preprocess'].map(k=>[k,['before','after'].map(l=>median(l,k))]))));
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
