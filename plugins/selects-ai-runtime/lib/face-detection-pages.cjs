"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const zlib = require("node:zlib");
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const {encodeDetectionPage, decodeDetectionPage} = require("./face-detection-columns.cjs");
const {normalizeFaceSamples} = require("./face-appearances.cjs");

// Detection, portrait sampling and motion recovery run in different passes.
// Replay the same five-second pages in each pass without resetting identities.
function faceDetectionPages(directory, windowFrames, signal) {
  let cached = -1, data;
  const sizes = [];
  const file = index => path.join(directory, "landmarks-" + index + ".bin.gz");
  async function load(index) {
    if (index !== cached) {
      const packed = await fs.readFile(file(index), { signal });
      const bytes = await gunzip(packed, { maxOutputLength: sizes[index] });
      signal.throwIfAborted();
      if (bytes.length !== sizes[index]) throw Error("Incomplete face detection page");
      data = decodeDetectionPage(bytes);
      cached = index;
    }
    return data;
  }
  return {
    async write(first, faces, coverage) {
      signal.throwIfAborted();
      const index = first / windowFrames;
      const bytes = encodeDetectionPage({faces, coverage});
      // These private five-second pages are created once and replayed several times.
      const packed = await gzip(bytes, { level: 3 });
      await fs.writeFile(file(index), packed, { flag: "wx", signal });
      sizes[index] = bytes.length;
    },
    async at(frame) {
      return (await load(Math.floor(frame / windowFrames))).faces[frame % windowFrames];
    },
    async shot(first, end, width, height) {
      const seen = [], coverage = [];
      for (let at = first; at < end;) {
        const page = await load(Math.floor(at / windowFrames)), start = at % windowFrames;
        const count = Math.min(end - at, page.faces.length - start);
        if (count <= 0) throw Error("Missing face detection frames");
        for(const row of normalizeFaceSamples(page.faces.slice(start,start+count),width,height)) seen.push(row);
        for(let i=0;i<count;i++) coverage.push(page.coverage[start+i]);
        at += count;
      }
      return {seen,coverage};
    },
  };
}
module.exports = { faceDetectionPages };
