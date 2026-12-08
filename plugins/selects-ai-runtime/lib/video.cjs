'use strict';
const { collectTool, startTool } = require('./process.cjs');
const { throwIfAborted } = require('./errors.cjs');
const { constantFrameRate } = require('./constant-frame-rate.cjs');
const fs = require('node:fs/promises');
const { timelineKey, readTimeline, writeTimeline } = require('./timeline-cache.cjs');
const { probeJSON } = require('./probe-cache.cjs');

function parseTimeBase(value) {
  const parts = typeof value === 'string' ? value.split('/').map(Number) : [];
  if (parts.length !== 2 || parts.some(part => !Number.isSafeInteger(part) || part <= 0)) {
    throw new Error('Source video time base is unavailable');
  }
  return { numerator: parts[0], denominator: parts[1] };
}

// Interpret the request's decimal seconds exactly when finding the first tick
// at/after a boundary. Floating-point ceil can add a tick at values such as 0.3.
function ceilingTimeTicks(seconds, timeBase) {
  const [coefficient, exponent = '0'] = String(seconds).toLowerCase().split('e');
  const [whole, fraction = ''] = coefficient.split('.');
  let numerator = BigInt(whole + fraction);
  let denominator = 1n;
  const scale = fraction.length - Number(exponent);
  if (scale >= 0) denominator = 10n ** BigInt(scale);
  else numerator *= 10n ** BigInt(-scale);
  numerator *= BigInt(timeBase.denominator);
  denominator *= BigInt(timeBase.numerator);
  const ticks = (numerator + denominator - 1n) / denominator;
  if (ticks > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Source range exceeds the safe timestamp limit');
  return Number(ticks);
}

// Timestamps relative to the first frame, or null unless they are safe integers that never go backwards.
function relativeTimeline(rawPts) {
  if (!Array.isArray(rawPts) || !rawPts.length || rawPts.some(value => !Number.isSafeInteger(value))) return null;
  const origin = rawPts[0];
  const sourcePts = rawPts.map(pts => pts - origin);
  if (sourcePts.some((pts, index) => !Number.isSafeInteger(pts) || pts < 0 || (index && pts < sourcePts[index - 1]))) return null;
  return sourcePts;
}

// -show_entries enables frame reads itself. Adding -show_frames also enables all
// side-data fields (including large Dolby Vision metadata). Keep timestamp-only
// selection and compact JSON for both range probes and full matte timelines.
async function probeVideo(config, request, signal, probeMetrics) {
  const filename = request.input.source.path;
  const data = await probeJSON(config, filename, [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=width,height,sample_aspect_ratio,avg_frame_rate,time_base,duration,start_time:stream_tags=rotate:stream_side_data=rotation:format=duration,start_time',
    '-of', 'json', filename,
  ], signal, data => {
    if (!data.streams?.[0]?.width || !data.streams[0].height) throw new Error('Source has no decodable video stream');
    parseTimeBase(data.streams[0].time_base);
  }, probeMetrics, 'metadata');
  const stream = data.streams?.[0];
  if (!stream || !stream.width || !stream.height) throw new Error('Source has no decodable video stream');
  const sourceSampleAspectRatio = stream.sample_aspect_ratio ?? null;
  if (sourceSampleAspectRatio !== null && sourceSampleAspectRatio !== '1:1') {
    throw new Error('PoC supports square sample aspect ratio 1:1 only; source reports ' + sourceSampleAspectRatio);
  }
  const pixelAspectRatioPolicy = sourceSampleAspectRatio === null ? 'unspecified-assumed-square' : 'square';
  const timeBase = parseTimeBase(stream.time_base);
  const rotation = Number(stream.side_data_list?.find(item => item.rotation != null)?.rotation ?? stream.tags?.rotate ?? 0);
  const quarterTurn = Math.abs(rotation % 180) === 90;
  const width = quarterTurn ? stream.height : stream.width;
  const height = quarterTurn ? stream.width : stream.height;
  if (width * height > 32_000_000) throw new Error('Source exceeds the PoC raster limit');
  // Face samples need timestamps only inside the requested range. Do not scan
  // an hour-long source to analyze a few seconds. Matte keeps its full clock
  // verification below because its output promises exact source frame indices.
  if (request.task === 'faces.detect' || request.task === 'objects.detect' || request.task === 'speakers.detect') {
    const readFrames = async interval => {
      const result = await probeJSON(config, filename, [
        // Use two decoding threads for frame timestamp probes, matching the RGB
        // decoder below. The default probe decoding is slower on long ranges.
        '-v', 'error', '-threads', '2', '-select_streams', 'v:0', '-read_intervals', interval,
        '-show_entries', 'frame=best_effort_timestamp', '-of', 'json=compact=1', filename,
      ], signal, result => {
        if (!relativeTimeline((result.frames ?? []).map(frame => frame.best_effort_timestamp))) {
          throw new Error('Source frame timestamps are unavailable or not ordered');
        }
      }, probeMetrics, 'frameTimeline');
      const points = (result.frames ?? []).map(frame => frame.best_effort_timestamp);
      if (!relativeTimeline(points)) throw new Error('Source frame timestamps are unavailable or not ordered');
      return points;
    };
    // Read enough packets to flush reordered frames, retaining the first
    // displayed timestamp rather than assuming stream.start_time is exact.
    const origin = (await readFrames('%+#64'))[0];
    const secondsPerTick = timeBase.numerator / timeBase.denominator;
    const originSeconds = origin * secondsPerTick;
    // Speakers decode their own 25 fps windows from the origin and never index
    // source frames, so the range's frame timestamps are not read.
    if (request.task === 'speakers.detect') return {
      width, height, rotation, sourceSampleAspectRatio, pixelAspectRatioPolicy,
      timestampOriginSeconds: originSeconds, timestampOriginPts: origin,
      formatStartTime: Number(data.format?.start_time ?? 0),
      averageFrameRate: stream.avg_frame_rate, timeBase: stream.time_base, timelineCached: false,
    };
    const { startSeconds, endSeconds } = request.input.sourceRange;
    const rangeStartPts = ceilingTimeTicks(startSeconds, timeBase);
    const rangeEndPts = ceilingTimeTicks(endSeconds, timeBase);
    const seekSeconds = Math.max(originSeconds, originSeconds + startSeconds - 2);
    const points = await readFrames(`${seekSeconds}%${originSeconds + endSeconds + 1}`);
    const selected = points.map(pts => pts - origin).filter(pts => pts >= rangeStartPts && pts < rangeEndPts);
    if (!selected.length || selected.length > 20_000) throw new Error('Range has no frames or exceeds the PoC frame limit');
    const streamEnd = Number(stream.start_time ?? originSeconds) + Number(stream.duration) - originSeconds;
    // An edit list can discard the last coded packets. At a verified stream
    // end the editor displays the final decoded picture until this timestamp.
    const lastPicture = request.task === 'faces.detect' && Number.isFinite(streamEnd) &&
      endSeconds >= streamEnd - secondsPerTick && points.at(-1) === origin + selected.at(-1)
      ? { time: selected.at(-1) * timeBase.numerator / timeBase.denominator, end: streamEnd } : undefined;
    return {
      width, height, rotation, sourceSampleAspectRatio, pixelAspectRatioPolicy,
      ...(lastPicture && { lastPicture }),
      framePts: selected,
      frameTimes: selected.map(pts => pts * timeBase.numerator / timeBase.denominator),
      timestampOriginSeconds: originSeconds, timestampOriginPts: origin,
      formatStartTime: Number(data.format?.start_time ?? 0),
      averageFrameRate: stream.avg_frame_rate, constantFrameRate: null,
      timeBase: stream.time_base, rangeStartPts, rangeEndPts,
      seekSeconds, timelineCached: false,
    };
  }
  // The frame timeline is a full pass over the file; a later job on the same unchanged file reuses it. A
  // cached timeline passes the same checks as a fresh one, and one that fails them is read again.
  const cacheKey = config.timelineCache ? await timelineKey(filename, await fs.stat(filename), config.tools.ffprobe) : null;
  const cached = cacheKey ? await readTimeline(config.timelineCache, cacheKey) : null;
  const cachedPts = cached && relativeTimeline(cached);
  const timelineCached = Boolean(cachedPts);
  let rawPts = cachedPts ? cached : null;
  let sourcePts = cachedPts;
  if (!rawPts) {
    const timeline = JSON.parse(await collectTool(config.tools.ffprobe, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'frame=best_effort_timestamp', '-of', 'json=compact=1', filename,
    ], { signal, metrics: config.processMetrics, operation: 'frameTimeline' }));
    rawPts = (timeline.frames ?? []).map(frame => frame.best_effort_timestamp);
    if (!rawPts.length || rawPts.some(value => !Number.isSafeInteger(value))) throw new Error('Source frame timestamps are unavailable');
    sourcePts = relativeTimeline(rawPts);
    if (!sourcePts) throw new Error('Source timestamps are not ordered or exceed the safe timestamp limit');
    if (cacheKey) await writeTimeline(config.timelineCache, cacheKey, rawPts);
  }
  const origin = rawPts[0];
  const { startSeconds, endSeconds } = request.input.sourceRange;
  const rangeStartPts = ceilingTimeTicks(startSeconds, timeBase);
  const rangeEndPts = ceilingTimeTicks(endSeconds, timeBase);
  const selectedPts = sourcePts.filter(pts => pts >= rangeStartPts && pts < rangeEndPts);
  const frameTimes = selectedPts
    .map(pts => pts * timeBase.numerator / timeBase.denominator);
  if (!frameTimes.length || frameTimes.length > 20_000) throw new Error('Range has no frames or exceeds the PoC frame limit');
  const verifiedRate = constantFrameRate(stream.avg_frame_rate, sourcePts, timeBase);
  // A mask covers complete displayed frames. Close a CFR interval on the
  // same exact frame-index quotient used by the editor, rather than the
  // requested decimal duration (which may cut through its last frame).
  const firstFrame = sourcePts.indexOf(selectedPts[0]);
  const fps = verifiedRate && verifiedRate.numerator / verifiedRate.denominator;
  return {
    width, height, rotation, frameTimes, sourceFrameCount: rawPts.length, sourceSampleAspectRatio, pixelAspectRatioPolicy,
    timestampOriginSeconds: origin * timeBase.numerator / timeBase.denominator,
    averageFrameRate: stream.avg_frame_rate,
    constantFrameRate: verifiedRate,
    ...(verifiedRate ? {
      sourceRange: { startSeconds: firstFrame / fps, endSeconds: (firstFrame + frameTimes.length) / fps },
    } : {}),
    timeBase: stream.time_base, rangeStartPts, rangeEndPts, timelineCached,
  };
}

async function* decodeFrames(config, request, video, signal, emitProgress, decoderMetrics, { reuseFrameBuffer = false, frameIndices, outputSize } = {}) {
  throwIfAborted(signal);
  // Match the probe clock: first displayed video frame is source playback zero.
  // Integer PTS avoids ffprobe's rounded *_time strings disagreeing with trim.
  const fastSeek = Number.isFinite(video.seekSeconds);
  const indices = frameIndices ?? video.frameTimes.map((_, i) => i);
  if (!indices.length || indices.some((n, i) => !Number.isInteger(n) || n < 0 || n >= video.frameTimes.length || (i && n <= indices[i - 1]))) {
    throw new Error('Invalid selected source frame indices');
  }
  // Limit filter arguments for Windows command-line bounds. Dense selections
  // keep the original decoder path; the face consumer still selects identically.
  const sparse = indices.length < video.frameTimes.length && indices.length <= 256;
  const outputIndices = sparse ? indices : video.frameTimes.map((_, i) => i);
  if (sparse && (!Array.isArray(video.framePts) || video.framePts.length !== video.frameTimes.length)) {
    throw new Error('Selected frames require verified source PTS');
  }
  // Check both index and exact PTS: dropped/corrupt decoder frames must fail
  // the output count check rather than silently shifting a sampled picture.
  const selection = sparse ? ',select=' + indices.map(n => `eq(n\\,${n})*eq(pts\\,${video.framePts[n]})`).join('+') : '';
  const width = outputSize?.width ?? video.width, height = outputSize?.height ?? video.height;
  if (outputSize && (![width, height].every(v => Number.isSafeInteger(v) && v >= 4 && v <= 960))) {
    throw new Error('Invalid face detector output dimensions');
  }
  const scale = outputSize ? ',scale=' + width + ':' + height + ':flags=bilinear' : '';
  const filters = `setpts=PTS-${fastSeek ? video.timestampOriginPts : 'STARTPTS'},trim=start_pts=${video.rangeStartPts}:end_pts=${video.rangeEndPts}${selection}${scale}`;
  const decoder = startTool(config.tools.ffmpeg, [
    '-v', 'error', '-nostdin', '-threads', '2',
    // Disable FFmpeg's seek-time discard: on offset containers it may discard
    // against a different origin. The integer trim below owns the exact cut.
    ...(fastSeek ? ['-copyts', '-noaccurate_seek', '-seek_timestamp', '1', '-ss', String(video.seekSeconds)] : []),
    '-i', request.input.source.path,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', filters, '-fps_mode', 'passthrough',
    // trim alone continues decoding the tail. The known frame bound makes ffmpeg
    // stop after the range's last output frame instead of traversing the file.
    '-frames:v', String(outputIndices.length), '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { signal, metrics: config.processMetrics, operation: 'videoDecode', onSpawn: pid => emitProgress({ step: 'decoding', decoderPid: pid }) });
  const size = width * height * 3;
  let frame = Buffer.allocUnsafe(size);
  let filled = 0;
  let index = 0;
  const iterator = decoder.child.stdout[Symbol.asyncIterator]();
  try {
    while (true) {
      const began = performance.now();
      const next = await iterator.next();
      decoderMetrics.decoderWaitMs += performance.now() - began;
      if (next.done) break;
      const chunk = next.value;
      let offset = 0;
      while (offset < chunk.length) {
        throwIfAborted(signal);
        const take = Math.min(size - filled, chunk.length - offset);
        chunk.copy(frame, filled, offset, offset + take);
        filled += take;
        offset += take;
        if (filled === size) {
          if (index >= outputIndices.length) throw new Error('Decoder produced more frames than the probed range');
          // Reused RGB is borrowed until the consumer calls next() again. All
          // copying resumes after yield, so serial inference and its initial
          // provider fallback can finish with this frame before it is replaced.
          const sourceIndex = outputIndices[index];
          yield { index: sourceIndex, sourceTimeSeconds: video.frameTimes[sourceIndex], rgb: frame };
          index++;
          if (!reuseFrameBuffer) frame = Buffer.allocUnsafe(size);
          filled = 0;
        }
      }
    }
    await decoder.completed;
    if (filled || index !== outputIndices.length) throw new Error(`Decoder frame count mismatch: expected ${outputIndices.length}, got ${index}`);
    decoderMetrics.decodedFrames = index;
  } finally {
    if (decoder.child.exitCode === null) decoder.child.kill('SIGKILL');
    // ChildProcess 'close' waits for stdio to close. A consumer can stop after a
    // yielded frame while stdout still holds unread bytes, so waiting for close
    // first deadlocks. Destroy the pipe before returning its manual iterator.
    decoder.child.stdout.destroy();
    if (iterator.return) await iterator.return().catch(() => {});
    await decoder.completed.catch(() => {});
  }
}
module.exports = { probeVideo, decodeFrames, ceilingTimeTicks };
