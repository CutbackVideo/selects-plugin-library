const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const panel = fs.readFileSync(__dirname + '/panel.tsx', 'utf8');
const source = panel.slice(panel.indexOf('function makePlan('), panel.indexOf('// End of timing plan'));
const makePlan = vm.runInNewContext('(' + source.trim() + ')');
const photos = Array.from({length:46}, (_,i) => 'p'+i);
// Independently measured left-hand picture changes in the decoded 60 fps reference.
const referenceStarts = [0,294,324,354,384,414,446,474,504,534,564,595,625,655,684,714,
  745,776,805,835,865,895,924,955,985,1015,1045,1075,1105,1135,1165,1195,1225,1255];
for (const opening of [null, 'opening', 'p0']) {
 for (const count of [1,2,3,17,25,32,33,34,46]) {
  test('reproduces every reference cut with '+count+' photos and opening '+opening,()=>{
   const input=photos.slice(0,count), plan=Array.from(makePlan(input,opening));
   assert.deepEqual(plan.map(s=>s.start),referenceStarts);
   assert.deepEqual(plan.map(s=>s.end),[...referenceStarts.slice(1),1402]);
   assert.equal(plan[0].id,opening??input[0]);
   assert.equal(new Set(plan.map(s=>s.id)).size,Math.min(34,new Set([opening??input[0],...input]).size));
   for(let i=1;i<plan.length;i++) {
    assert.ok(input.includes(plan[i].id));
    if(plan[i].id===plan[i-1].id) {
     assert.equal(count,1);
     assert.notEqual(plan[i].zoom,plan[i-1].zoom);
    }
   }
  });
 }
}
test('ignores duplicate picks when choosing which shots to reuse',()=>{
 const shots=p=>Array.from(makePlan(p,null),s=>s.id);
 assert.deepEqual(shots(['a','b','a','c']),shots(['a','b','c']));
});
test('Recreate can open a photo-only album or the same album with one opening video', () => {
 const inputs=require('./plugin.json').inputs;
 assert.equal(inputs.length,1); assert.deepEqual(inputs[0].accepts,['image','video']);
 assert.equal(inputs[0].min,1); assert.ok(inputs[0].max<=50);
});
