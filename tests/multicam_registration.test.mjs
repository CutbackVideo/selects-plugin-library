import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const panel = readFileSync(new URL('../plugins/multicam-generator/panel.tsx', import.meta.url), 'utf8');
const pipeline = panel.slice(panel.indexOf('  async function pipeline('), panel.indexOf('  async function generate('));
const generationId = 'selects-' + 'a'.repeat(64);

// Run the panel's real queued-job loop with recorded reply shapes and a virtual timer.
function runQueued(task, replies) {
  const records = [], calls = [], waits = [];
  const mounted = {current:true};
  const run = vm.runInNewContext('(' + pipeline.trim() + ')', {
    mounted, current:async () => true, report() {}, LABELS:{}, JOB_ID:/^selects-[a-f0-9]{64}$/,
    safeDetail:String, resolveResource:async () => ({}),
    api:async (_job, command) => {
      calls.push(command.method);
      assert.equal(command.method, 'queue.result');
      assert.ok(replies.length, 'unexpected extra poll');
      return {selects:{jobId:generationId, ...replies.shift()}};
    },
    save:async job => {
      records.push(job);
      if (['angle_ready','ready'].includes(job.phase)) mounted.current = false;
    },
    setTimeout:(resume, ms) => { waits.push(ms); resume(); },
  });
  return {done:run({task, phase:task === 'angle' ? 'queued' : 'lip_queued', generationId}), records, calls, waits};
}

for (const task of ['angle', 'lipsync']) {
  test(task + ': registration denied ends polling without submitting another generation', async () => {
    const code = 'generation_media_registration_forbidden';
    const {done, calls, waits, records} = runQueued(task, [{status:'succeeded', deliveryStatus:'archive_failed', error:{code}}]);
    await assert.rejects(done, {message:code});
    assert.equal(records.at(-1).phase, 'failed');
    assert.equal(records.at(-1).generationId, generationId);
    assert.deepEqual(calls, ['queue.result']);
    assert.deepEqual(waits, []);
  });
}

test('pending delivery keeps polling the same job until its clip is imported', async () => {
  const {done, calls, waits, records} = runQueued('angle', [
    {status:'succeeded', deliveryStatus:'pending'},
    {status:'succeeded', deliveryStatus:'imported', outputs:[{status:'imported', resourceId:'resource-id'}]},
  ]);
  await done;
  assert.deepEqual(waits, [30000]);
  assert.deepEqual(calls, ['queue.result', 'queue.result']);
  assert.equal(records.at(-1).phase, 'angle_ready');
  assert.equal(records.at(-1).generatedResourceId, 'resource-id');
});
