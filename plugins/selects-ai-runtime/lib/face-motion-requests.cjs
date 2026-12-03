"use strict";
const MAX_RETAINED_FRAMES = 4096;
/** Share exact CSRT work across recovery passes for one clip analysis. */
function reuseFaceMotionRequests(trackRegion, analysisSignal) {
  const active = new Map();
  const completed = new Map();
  let retainedFrames = 0;
  return async (request, signal, progress) => {
    signal.throwIfAborted();
    if (signal !== analysisSignal || progress)
      return trackRegion(request, signal, progress);
    const {
      path,
      displayWidth,
      displayHeight,
      startSeconds,
      fps,
      frameCount,
      reverse,
      region,
    } = request;
    const key = JSON.stringify([
      path,
      displayWidth,
      displayHeight,
      startSeconds,
      fps,
      frameCount,
      reverse === true,
      region.x,
      region.y,
      region.width,
      region.height,
    ]);
    const saved = completed.get(key);
    if (saved) return saved.track;
    const pending = active.get(key);
    if (pending) return pending;
    const work = trackRegion(request, signal)
      .then((track) => {
        signal.throwIfAborted();
        if (track && frameCount <= MAX_RETAINED_FRAMES) {
          while (retainedFrames + frameCount > MAX_RETAINED_FRAMES) {
            const [oldest, entry] = completed.entries().next().value;
            completed.delete(oldest);
            retainedFrames -= entry.frames;
          }
          completed.set(key, { track, frames: frameCount });
          retainedFrames += frameCount;
        }
        return track;
      })
      .finally(() => active.delete(key));
    active.set(key, work);
    return work;
  };
}

module.exports = { reuseFaceMotionRequests };
