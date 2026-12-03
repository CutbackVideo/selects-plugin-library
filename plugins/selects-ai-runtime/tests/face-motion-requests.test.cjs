const {test}=require('node:test'),assert=require('node:assert/strict');
const {reuseFaceMotionRequests}=require('../lib/face-motion-requests.cjs');
const req={frameCount:2,region:{x:.1,y:.2,width:.3,height:.3}};
test('shares matching in-flight and completed work within a clip',async()=>{
 const signal=new AbortController().signal, pending=Promise.withResolvers();let calls=0;
 const track=reuseFaceMotionRequests(async()=>{calls++;return pending.promise},signal);
 const first=track(req,signal),second=track({...req,reverse:false},signal);
 assert.equal(calls,1);pending.resolve({});await Promise.all([first,second]);await track(req,signal);assert.equal(calls,1);
 await track({...req,reverse:true},signal);await track(req,new AbortController().signal);assert.equal(calls,3);
});
test('retries unavailable and failed tracks and observes cancellation',async()=>{
 const c=new AbortController();let calls=0;
 const track=reuseFaceMotionRequests(async()=>{if(++calls===1)return null;if(calls===2)throw Error('failed');return {}},c.signal);
 assert.equal(await track(req,c.signal),null);await assert.rejects(track(req,c.signal),/failed/);assert.deepEqual(await track(req,c.signal),{});
 c.abort();await assert.rejects(track(req,c.signal),{name:'AbortError'});assert.equal(calls,3);
});
