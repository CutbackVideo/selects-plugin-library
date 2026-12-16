'use strict';

const PAGE_FRAMES = 512;

/** Write bounded, lossless pages after one continuous tracker pass. */
async function writeRegionFollowPages(document, write, signal) {
  if (!document.match) return document;
  const { bounds, review, first } = document.match.motion;
  const frames = bounds.length / 4;
  const pages = [];
  let reviewCursor = 0;
  for (let from = 0; from < frames; from += PAGE_FRAMES) {
    signal.throwIfAborted();
    const to = Math.min(from + PAGE_FRAMES, frames);
    const values = new Uint8Array((to - from) * 32);
    const view = new DataView(values.buffer);
    for (let i = from * 4; i < to * 4; i++)
      view.setFloat64((i - from * 4) * 8, bounds[i], true);
    const marks = [];
    while (reviewCursor < review.length && review[reviewCursor] < first + to) {
      const frame = review[reviewCursor++];
      if (frame >= first + from) marks.push(frame);
    }
    const page = { coordinates: btoa(String.fromCharCode(...values)), review: marks };
    const bytes = new TextEncoder().encode(JSON.stringify(page));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const digest = Array.from(hash, value => value.toString(16).padStart(2, '0')).join('');
    await write(pages.length, bytes);
    pages.push(digest);
  }
  return {
    ...document,
    match: { ...document.match, motion: { first, frames, pages } },
  };
}

module.exports = { writeRegionFollowPages };
