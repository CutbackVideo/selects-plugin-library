"use strict";
const { thumbnail, difference } = require("./frame-change.cjs");

// A target may disappear locally without the rest of the picture changing.
// Keep the last scene thumbnail when most of the image changes abruptly.
function manualShotContinuity() {
  let previous, departed;
  return function canVerify(bytes, width, height) {
    const next = thumbnail(bytes, width, height);
    if (previous && !departed) {
      const { mean, changedFraction } = difference(previous, next);
      if (mean > 0.16 && changedFraction > 0.6) departed = previous;
    }
    previous = next;
    if (!departed) return true;
    const { mean, changedFraction } = difference(departed, next);
    if (mean > 0.12 || changedFraction > 0.45) return false;
    departed = undefined;
    return true;
  };
}
module.exports = { manualShotContinuity };
