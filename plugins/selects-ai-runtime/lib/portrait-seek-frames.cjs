"use strict";

// FFmpeg receives accurate input seek times in microseconds. Locate the first
// displayed source PTS at or beyond the rounded stream tick. If the requested
// time lies near a rounding boundary, use the original one-picture seek.
function seekIndex(time, video) {
  if (video.rotation !== 0 || !Number.isFinite(video.formatStartTime) ||
      Math.abs(video.formatStartTime - video.timestampOriginSeconds) > 1e-7)
    return;
  const [num, den] = video.timeBase?.split("/").map(Number) ?? [];
  if (!(num > 0 && den > 0) || !Number.isFinite(time)) return;
  const pts = video.framePts;
  const target = (time + video.formatStartTime - video.timestampOriginSeconds) * den / num;
  const uncertainty = 2e-6 * den / num;
  const lo = Math.round(target - uncertainty), hi = Math.round(target + uncertainty);
  if (!pts?.length || lo < pts[0] || hi > pts[pts.length - 1]) return;
  let low = 0, high = pts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (pts[middle] < lo) low = middle + 1;
    else high = middle;
  }
  if (pts[low] < hi || pts[low] === pts[low + 1]) return;
  return low;
}

async function* readSeekPortraits(frames, windows, input, decode, pictureAt, signal) {
  const pending = [...frames].sort((a, b) => a - b);
  let cursor = 0;
  for (const window of windows) {
    signal.throwIfAborted();
    const {video} = window;
    const last = video.frameTimes.at(-1);
    const indices = new Map();
    while (cursor < pending.length) {
      const frame = pending[cursor];
      const time = input.sourceRange.startSeconds + frame / input.analysis.fps;
      if (time > last + 1e-7) break;
      cursor++;
      const index = seekIndex(time, video);
      if (index === undefined) {
        yield [frame, await pictureAt(frame)];
        continue;
      }
      const row = indices.get(index);
      if (row) row.push(frame);
      else indices.set(index, [frame]);
    }
    if (indices.size) {
      try {
        for await (const [index, picture] of decode(window, [...indices.keys()])) {
          const requested = indices.get(index);
          if (!requested || !picture) continue;
          indices.delete(index);
          for (const frame of requested) yield [frame, picture];
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!indices.size) throw error;
      }
      // A decoder can stop before the last requested picture. Keep the
      // original single-picture semantics for every undelivered edit frame.
      for (const requests of indices.values()) {
        for (const frame of requests) {
          signal.throwIfAborted();
          yield [frame, await pictureAt(frame)];
        }
      }
    }
  }
  while (cursor < pending.length) {
    signal.throwIfAborted();
    const frame = pending[cursor++];
    yield [frame, await pictureAt(frame)];
  }
}

module.exports = { readSeekPortraits, seekIndex };
