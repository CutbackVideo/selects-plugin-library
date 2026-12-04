'use strict';

// Publish the same crop used for grouping, once per distinct image in this job.
async function storeFacePortraits(appearances, write, signal) {
  const stored = new Map();
  for (const appearance of appearances) {
    const image = appearance.portrait;
    if (!image) continue;
    signal.throwIfAborted();
    let id = stored.get(image);
    if (!id) {
      const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+=*)$/.exec(image);
      if (!match) throw new Error('Invalid generated face portrait');
      const bytes = Uint8Array.from(atob(match[2]), char => char.charCodeAt(0));
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      id = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
        + (match[1] === 'png' ? '.png' : '.jpg');
      await write('portraits/' + id, bytes);
      stored.set(image, id);
    }
    appearance.portraitId = id;
    delete appearance.portrait;
  }
}
module.exports = { storeFacePortraits };
