"use strict";

// Include the last requested frame even if the final interval is shorter.
function countSamples(first, count, total, stride) {
  const end = first + count;
  const regular = Math.ceil(end / stride) - Math.ceil(first / stride);
  return regular + Number(end === total && (total - 1) % stride !== 0);
}

function expandSamples(track, frameCount, stride) {
  if (stride === 1) return track;
  const offsets = [],
    uncertain = [];
  const hidden = new Set(track.uncertain);
  let lastObserved = -1;
  for (let i = 0; i < frameCount; i++) {
    const previous = Math.floor(i / stride);
    const next = Math.ceil(i / stride);
    const first = previous * stride;
    const end = Math.min(next * stride, frameCount - 1);
    const weight = i === first ? 0 : (i - first) / (end - first);
    if (
      (weight < 1 && hidden.has(previous)) ||
      (weight > 0 && hidden.has(next))
    ) {
      uncertain.push(i);
      offsets.push(0, 0, 0, 0);
      continue;
    }
    lastObserved = i;
    for (let c = 0; c < 4; c++) {
      const a = track.offsets[previous * 4 + c],
        b = track.offsets[next * 4 + c];
      offsets.push(a + weight * (b - a));
    }
  }
  return {
    offsets,
    uncertain,
    review: [],
    lost: lastObserved + 1 < frameCount ? [lastObserved + 1] : [],
  };
}

module.exports = { countSamples, expandSamples };
