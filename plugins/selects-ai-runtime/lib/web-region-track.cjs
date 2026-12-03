"use strict";
const { trackingFrameSize } = require("./tracking-frame-size.cjs");
const pins = {
  "csrt.mjs": {
    path: "web/csrt.mjs",
    size: 31925,
    sha256: "d8f4c3856095aa236f4e17e887f02da9a6813efdc7c516b66f62dfd5c839e742",
  },
  "csrt.wasm": {
    path: "web/csrt.wasm",
    size: 3593942,
    sha256: "d4c19b6d526db9fc844c0672486f8a8fff4d0092a348b8d4de42145c21511545",
  },
};
async function runRegion(context) {
  const {
    request: { input },
    source,
    readPackageFile,
    importModule,
    emitProgress,
    signal,
  } = context;
  const { fps, frameCount, reverse, region } = input.tracking;
  if (
    !Number.isInteger(frameCount) ||
    frameCount < 1 ||
    frameCount > 1000000 ||
    !Number.isFinite(fps) ||
    fps <= 0
  )
    throw new Error("Invalid region tracking range");
  const { width } = trackingFrameSize(source.width, source.height, region);
  const [glue, wasmBinary] = await Promise.all([
    readPackageFile(pins["csrt.mjs"]),
    readPackageFile(pins["csrt.wasm"]),
  ]);
  const load = (await importModule(glue)).default;
  const cv = await load({ wasmBinary, locateFile: () => "csrt.wasm" });
  const times = Array.from(
    { length: frameCount },
    (_, i) =>
      input.sourceRange.startSeconds +
      ((reverse ? frameCount - 1 - i : i) + 0.001) / fps,
  );
  const offsets = [],
    uncertain = [];
  let previous = [0, 0, 0, 0],
    lastObserved = 0,
    i = 0;
  for await (const canvas of source.canvasesAt(times, width)) {
    signal.throwIfAborted();
    const w = canvas.width,
      h = canvas.height;
    const ptr = cv._prepare(w, h);
    cv.HEAPU8.set(canvas.getContext("2d").getImageData(0, 0, w, h).data, ptr);
    const x = Math.min(w - 1, Math.round(region.x * w)),
      y = Math.min(h - 1, Math.round(region.y * h));
    const bw = Math.max(1, Math.min(w - x, Math.round(region.width * w))),
      bh = Math.max(1, Math.min(h - y, Math.round(region.height * h)));
    if (i === 0) cv._initialize(x, y, bw, bh);
    else {
      const address = cv._update();
      if (address) {
        const [l, t, r, b] = cv.HEAP32.subarray(address / 4, address / 4 + 4);
        previous = [(l - x) / w, (t - y) / h, (r - bw) / w, (b - bh) / h];
        lastObserved = i;
      } else uncertain.push(i);
    }
    offsets.push(...previous);
    i++;
    if (i % 8 === 0 || i === frameCount)
      await emitProgress({
        step: "regions.track",
        completed: i,
        total: frameCount,
      });
  }
  if (i !== frameCount) throw new Error("Incomplete region track");
  return {
    files: {
      track: {
        name: "track.json",
        mediaType: "application/json",
        json: {
          offsets,
          uncertain,
          lost: lastObserved === frameCount - 1 ? [] : [lastObserved + 1],
        },
      },
    },
    metrics: { frames: i },
    diagnostics: {},
  };
}
module.exports = { runRegion };
