"use strict";
const path = require("node:path");
const { createWriteStream } = require("node:fs");
const fs = require("node:fs/promises");
const { pipeline } = require("node:stream/promises");
const { startTool } = require("./process.cjs");

const MAX_BYTES = 128 * 1024 * 1024;
const FREE_RESERVE = 256 * 1024 * 1024;

function faceMotionField(input, ffmpeg, scratch, signal, lastPicture = () => undefined) {
  const {fps, frameCount} = input.analysis;
  let ready, file;
  const reads = new Map();
  function movingFrames() {
    const held = lastPicture(), start = input.sourceRange.startSeconds;
    if (!held || input.sourceRange.endSeconds > held.end + 1e-6 ||
        start + (frameCount - 1) / fps >= held.end) return frameCount;
    const firstHeld = Math.max(0, Math.ceil((held.time - start - 1e-6) * fps));
    return firstHeld < frameCount - 1 ? firstHeld : frameCount;
  }
  async function prepare(width, height, count) {
    const scale = Math.min(1, 288 / Math.max(width, height));
    const w = Math.max(8, 2 * Math.round(width * scale / 2));
    const h = Math.max(8, 2 * Math.round(height * scale / 2));
    const cols = Math.floor((w + 1) / 4), rows = Math.floor((h + 1) / 4);
    const stride = cols * rows * 4;
    const bytes = (count - 1) * stride * 2;
    if (count < 2 || bytes > MAX_BYTES || !bytes) return;
    const space = await fs.statfs(scratch);
    if (space.bavail * space.bsize < bytes + FREE_RESERVE) return;
    const cancel = new AbortController(), active = AbortSignal.any([signal, cancel.signal]);
    const jobs = [];
    const startSeconds = input.sourceRange.startSeconds;
    const seek = Math.max(0, Math.floor(startSeconds) - 2);
    const clock = seek ? `PTS-${startSeconds-seek}/TB` : `PTS-STARTPTS-${startSeconds}/TB`;
    try {
      const decoder = startTool(ffmpeg, ["-nostdin", "-loglevel", "error", "-threads", "2",
        "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,matroska,webm,avi,mpegts,mxf", ...(seek ? ["-ss", String(seek)] : []), "-i", input.source.path, "-map", "0:v:0", "-an", "-sn", "-dn",
        "-vf", `setpts=${clock},fps=${fps}:start_time=0:round=up,scale=${w}:${h}:flags=bilinear`,
        "-frames:v", String(count), "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"], {signal: active});
      jobs.push(decoder.completed);
      const worker = path.join(__dirname, "../native/bin/selects-nanotrack" + (process.platform === "win32" ? ".exe" : ""));
      const field = startTool(worker, ["--motion-field", String(w), String(h), String(count)], {signal:active, stdin:true});
      jobs.push(field.completed);
      const name = path.join(scratch, "face-motion.bin");
      // A Windows child can close its stdin handle after consuming the last
      // frame but before Node receives the pipe's finish notification.
      // Count successfully delivered frames and await both exit codes.
      async function sendFrames() {
        let bytesSent = 0;
        const input = field.child.stdin;
        input.on("error", () => {});
        for await (const chunk of decoder.child.stdout) {
          active.throwIfAborted();
          await new Promise((resolve, reject) =>
            input.write(chunk, error => error ? reject(error) : resolve()));
          bytesSent += chunk.length;
        }
        input.end();
        if (bytesSent !== w * h * count) throw Error("Incomplete motion input");
      }
      jobs.push(sendFrames(),
        pipeline(field.child.stdout, createWriteStream(name, {flags:"wx"}), {signal:active}));
      await Promise.all(jobs);
      file = await fs.open(name, "r");
      if ((await file.stat()).size !== bytes) throw Error("Incomplete face motion field");
      return {width:w, height:h, cols, rows, stride};
    } finally {
      cancel.abort();
      await Promise.allSettled(jobs);
    }
  }
  async function plane(field, index) {
    let entry = reads.get(index);
    if (!entry) {
      entry = (async () => {
        const data = Buffer.allocUnsafe(field.stride);
        let offset = 0;
        while (offset < data.length) {
          const {bytesRead} = await file.read(data, offset, data.length - offset, index * field.stride + offset);
          if (!bytesRead) throw Error("Missing face motion field frame");
          offset += bytesRead;
        }
        return data;
      })();
      reads.set(index, entry);
      if (reads.size > 128) reads.delete(reads.keys().next().value);
    }
    return entry;
  }
  async function follow(startSeconds, request) {
    if (request.fps !== fps || request.frameCount < 2 || request.frameCount > Math.ceil(15 * fps)) return;
    const editFrame = (startSeconds-input.sourceRange.startSeconds)*fps;
    const origin = Math.round(editFrame), count = request.frameCount;
    if (Math.abs(editFrame - origin) > 1e-5 || origin < 0 || origin + count > frameCount) return;
    // The renderer holds the last verified source picture. A missing tail
    // in the fps decoder must not discard motion for the entire clip.
    const moving = movingFrames();
    if (origin >= moving) {
      signal.throwIfAborted();
      return { offsets: Array(count * 4).fill(0), uncertain: [], lost: [], review: [] };
    }
    if (origin + count > moving) return; // The transition into the final picture needs the tracker.
    ready ??= prepare(request.displayWidth, request.displayHeight, moving).catch(error => {
      signal.throwIfAborted();
      return undefined;
    });
    const field = await ready;
    if (!field) return;
    const {width, height, cols, rows} = field;
    const {x, y, width:bw, height:bh} = request.region;
    let left = x, top = y, uncertain = 0;
    // A long request can have a short burst of unreliable flow even when the
    // whole-request average looks safe. Return to NanoTrack for that request.
    const recent = count > 5 * fps ? new Uint8Array(Math.max(3, Math.ceil(fps))) : undefined;
    let recentUncertain = 0;
    const offsets = [0,0,0,0];
    for (let i = 1; i < count; i++) {
      signal.throwIfAborted();
      const index = request.reverse ? (origin + count - i - 1) * 2 + 1 : (origin + i - 1) * 2;
      const [vectors, back] = await Promise.all([plane(field,index),plane(field,index^1)]);
      const dx = [], dy = [], cycle = [];
      for (const u of [0.18,0.5,0.82]) for (const v of [0.18,0.5,0.82]) {
        const col = Math.min(cols - 1, Math.max(0, Math.round(((left + u * bw) * width - 2) / 4)));
        const row = Math.min(rows - 1, Math.max(0, Math.round(((top + v * bh) * height - 2) / 4)));
        const at = (row * cols + col) * 4;
        const vx=vectors.readInt16LE(at)/16, vy=vectors.readInt16LE(at+2)/16;
        dx.push(vx/width);dy.push(vy/height);
        const bx=Math.max(0,Math.min(cols-1,Math.round(col+vx/4)));
        const by=Math.max(0,Math.min(rows-1,Math.round(row+vy/4)));
        const undo=(by*cols+bx)*4;
        cycle.push(Math.hypot(vx+back.readInt16LE(undo)/16,vy+back.readInt16LE(undo+2)/16));
      }
      dx.sort((a,b)=>a-b); dy.sort((a,b)=>a-b);cycle.sort((a,b)=>a-b);
      const unreliable = dx[7] - dx[1] > bw * 0.30 || dy[7] - dy[1] > bh * 0.30 ||
        cycle[4] > Math.max(1.5, 0.15 * Math.min(bw * width, bh * height));
      if (unreliable) uncertain++;
      if (recent) {
        const slot = i % recent.length;
        recentUncertain += Number(unreliable) - recent[slot];
        recent[slot] = Number(unreliable);
        if (recentUncertain > Math.max(2, 0.24 * recent.length)) return;
      }
      if (uncertain > Math.max(1,count*0.12)) return;
      left = Math.min(1-bw,Math.max(0,left+dx[4]));
      top = Math.min(1-bh,Math.max(0,top+dy[4]));
      offsets.push(left-x,top-y,0,0);
    }
    return {offsets, uncertain:[], lost:[], review:[]};
  }
  let unavailable = false;
  return {async follow(...args) {
    if (unavailable) return;
    try {return await follow(...args)}
    catch(error) {signal.throwIfAborted(); unavailable=true; return undefined}
  }, async close() {
    await ready?.catch(()=>{});
    reads.clear();
    await file?.close();
  }};
}
module.exports = { faceMotionField };
