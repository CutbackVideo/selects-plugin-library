"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const {normalizeFaceSamples} = require("./face-appearances.cjs");

// Detection, portrait sampling and motion recovery run in different passes.
// Replay the same five-second pages in each pass without resetting identities.
function faceDetectionPages(directory, windowFrames, signal) {
  let cached = -1, data;
  const file = index => path.join(directory, "landmarks-" + index + ".json");
  async function load(index) {
    if (index !== cached) {
      data = JSON.parse(await fs.readFile(file(index), { encoding: "utf8", signal }));
      cached = index;
    }
    return data;
  }
  return {
    async write(first, faces, coverage) {
      signal.throwIfAborted();
      await fs.writeFile(file(first / windowFrames), JSON.stringify({faces,coverage}), { flag: "wx", signal });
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
