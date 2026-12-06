const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const panel = fs.readFileSync(__dirname + '/panel.tsx', 'utf8');
const source = panel.slice(panel.indexOf('function makePlan('), panel.indexOf('// End of timing plan'));
const makePlan = vm.runInNewContext('(' + source.trim() + ')');
const photos = Array.from({length:46}, (_,i) => 'p'+i);
test('uses the measured cut frames of the original audio, from sample zero through the closing shot', () => {
 const plan=makePlan(60,photos,'opening');
 assert.equal(plan.length,34);
 assert.deepEqual(Array.from(plan.slice(1,8),s=>s.start),[294,324,354,384,414,446,474]);
 assert.equal(plan.at(-1).start,1255);
 assert.equal(plan.at(-1).end,1402);
 assert.equal(new Set(plan.map(s=>s.id)).size,34);
});
for (const fps of [24, 29.97, 30, 60]) for(const count of [1, 2, 3, 17, 33, 34, 46]){
 test('no filler, gaps or repeated photos at '+fps+' fps with '+count+' stills',()=>{
  const input=photos.slice(0,count),plan=makePlan(fps,input,null);
  assert.equal(plan[0].start,0);assert.equal(plan.at(-1).end,Math.round(1402*fps/60));
  assert.equal(plan.length,Math.min(34,count));assert.equal(new Set(plan.map(s=>s.id)).size,plan.length);
  for(let i=0;i<plan.length;i++){assert.ok(plan[i].end>plan[i].start);if(i)assert.equal(plan[i].start,plan[i-1].end);}
 });
}
test('when opener and album contain the same image it appears once', ()=>{
 const plan=makePlan(30,['a','a','b','c'],'a');
 assert.equal(new Set(plan.map(s=>s.id)).size,plan.length);
});
test('Recreate can open a photo-only album or the same album with one opening video', () => {
 const inputs=require('./plugin.json').inputs;
 assert.equal(inputs.length,1); assert.deepEqual(inputs[0].accepts,['image','video']);
 assert.equal(inputs[0].min,1); assert.ok(inputs[0].max<=50);
});
