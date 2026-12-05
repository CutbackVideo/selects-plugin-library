"use strict";
const { createInterface } = require("node:readline");
const { manualShotContinuity } = require("./manual-shot-continuity.cjs");
const { regionAppearanceGuard } = require("./region-reacquisition.cjs");

async function* images(chunks, size) {
  const frame = Buffer.allocUnsafe(size);
  let filled = 0;
  for await (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.length) {
      const n = Math.min(size - filled, chunk.length - offset);
      frame.set(chunk.subarray(offset, offset + n), filled);
      filled += n;
      offset += n;
      if (filled === size) {
        yield frame;
        filled = 0;
      }
    }
  }
  if (filled) throw Error("Incomplete tracking frame");
}

function colorBin(b, g, r) {
  const peak = Math.max(r, g, b),
    chroma = peak - Math.min(r, g, b);
  if (chroma < 20 || chroma < peak * 0.2)
    return 6 + Math.min(2, Math.floor(peak / 86));
  const hue =
    peak === r
      ? (g - b) / chroma
      : peak === g
        ? 2 + (b - r) / chroma
        : 4 + (r - g) / chroma;
  return (Math.round(hue) + 6) % 6;
}

function appearanceImage(bgr, width, height, w, h, gray, colors) {
  for (let y = 0; y < h; y++) {
    const row = Math.floor(((y + 0.5) * height) / h) * width;
    for (let x = 0; x < w; x++) {
      const at = (row + Math.floor(((x + 0.5) * width) / w)) * 3;
      colors[y * w + x] = colorBin(bgr[at], bgr[at + 1], bgr[at + 2]);
      gray[y * w + x] =
        (bgr[at] * 29 + bgr[at + 1] * 150 + bgr[at + 2] * 77 + 128) >>> 8;
    }
  }
  return { w, h, gray, colors };
}

// Consume one decoded stream. When the selected texture reappears, restart the
// native tracker on that image so its old trajectory cannot keep following the occluder.
async function trackManualRegion(
  chunks,
  width,
  height,
  r,
  startWorker,
  progress,
  signal,
) {
  const { x, y, width: bw, height: bh } = r.region,
    seed = [x, y, x + bw, y + bh];
  const scale = Math.min(
    1,
    Math.max(
      192 / Math.max(width, height),
      16 / Math.min(bw * width, bh * height),
    ),
    512 / Math.max(width, height),
  );
  const w = Math.max(1, Math.round(width * scale)),
    h = Math.max(1, Math.round(height * scale)),
    gray = new Uint8Array(w * h),
    colors = new Uint8Array(w * h);
  const offsets = [],
    uncertain = [];
  let worker,
    lines,
    done,
    guard,
    i = 0,
    lastObserved = -1;
  async function stopWorker() {
    if (!worker) return;
    worker.stdin.destroy();
    worker.kill();
    await done;
  }
  function start(box) {
    const left = Math.min(width - 1, Math.max(0, Math.round(box[0] * width)));
    const top = Math.min(height - 1, Math.max(0, Math.round(box[1] * height)));
    const rw = Math.max(
      1,
      Math.min(width - left, Math.round((box[2] - box[0]) * width)),
    );
    const rh = Math.max(
      1,
      Math.min(height - top, Math.round((box[3] - box[1]) * height)),
    );
    worker = startWorker(left, top, rw, rh, r.frameCount - i);
    done = new Promise((resolve) => {
      worker.once("error", resolve);
      worker.once("close", resolve);
    });
    worker.stdin.on("error", () => {}); // The write callback or a closed stdout reports the failed frame.
    lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  }
  async function sample(bytes) {
    await new Promise((resolve, reject) =>
      worker.stdin.write(bytes, (e) => (e ? reject(e) : resolve())),
    );
    const reply = await lines.next();
    if (reply.done) throw Error("Missing tracking output");
    if (reply.value === "-") return;
    const raw = reply.value.split(" ").map(Number);
    if (raw.length !== 4 || !raw.every(Number.isSafeInteger))
      throw Error("Invalid tracking box");
    const [x, y, w, h] = raw;
    return [x / width, y / height, (x + w) / width, (y + h) / height];
  }
  const sameShot = manualShotContinuity();
  try {
    start(seed);
    for await (const bytes of images(chunks, width * height * 3)) {
      signal.throwIfAborted();
      if (i >= r.frameCount) throw Error("Unexpected tracking frame");
      const proposal = await sample(bytes);
      const image = appearanceImage(bytes, width, height, w, h, gray, colors);
      const continuous = sameShot(bytes, width, height);
      let box = proposal;
      if (!i) {
        box = seed;
        guard = regionAppearanceGuard(image, seed);
      } else if (!continuous) {
        box = undefined;
      } else if (guard) {
        box = guard(image, proposal);
        if (box && box !== proposal) {
          await stopWorker();
          start(box);
          await sample(bytes);
        }
      }
      if (box) {
        offsets.push(
          box[0] - x,
          box[1] - y,
          box[2] - box[0] - bw,
          box[3] - box[1] - bh,
        );
        lastObserved = i;
      } else {
        offsets.push(0, 0, 0, 0);
        uncertain.push(i);
      }
      i++;
      if (i % 8 === 0 || i === r.frameCount) progress(i);
    }
    if (i !== r.frameCount) throw Error("Incomplete tracking output");
    worker.stdin.end();
    const status = await done;
    if (status !== 0) throw Error("Region tracking process failed");
    return {
      offsets,
      uncertain,
      review: [],
      lost: lastObserved === i - 1 ? [] : [lastObserved + 1],
    };
  } finally {
    await stopWorker();
  }
}
module.exports = { trackManualRegion };
