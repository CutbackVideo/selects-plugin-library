'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { writeRegionFollowPages } = require('../lib/region-follow-pages.cjs');

test('packages long outputs without changing coordinates or boundary review marks', async () => {
  const first = 319_000;
  const frameCount = 1_027;
  const bounds = Array.from({ length: frameCount * 4 }, (_, i) => (i % 73) / 73);
  const review = [first, first + 511, first + 512, first + 1_024, first + 1_026];
  const match = { anchor: first, rect: bounds.slice(0, 4), motion: { first, bounds, review } };
  const pages = [];
  const result = await writeRegionFollowPages({ match }, (index, bytes) => {
    assert.equal(index, pages.length);
    assert.ok(bytes.length < 32 * 1024);
    pages.push(Buffer.from(bytes));
  }, new AbortController().signal);
  assert.equal(result.match.motion.frames, frameCount);
  assert.equal(result.match.motion.pages.length, 3);
  assert.ok(!Object.hasOwn(result.match.motion, 'bounds'));
  const seen = [];
  const markers = [];
  for (const [index, bytes] of pages.entries()) {
    const page = JSON.parse(bytes);
    const numbers = Buffer.from(page.coordinates, 'base64');
    for (let offset = 0; offset < numbers.length; offset += 8) seen.push(numbers.readDoubleLE(offset));
    markers.push(...page.review);
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    assert.equal(result.match.motion.pages[index], digest);
  }
  assert.deepEqual(seen, bounds);
  assert.deepEqual(markers, review);
});
