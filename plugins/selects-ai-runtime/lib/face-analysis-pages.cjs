'use strict';
// Lossless paged wire format consumed by the Selects face analysis reader.
const facePageBytes = 256 * 1024;
const spans = [
  "appearances",
  "coverageOnly",
  "continuations",
  "guardContinuations",
  "observedContinuations",
  "independentCoverage",
  "upperBodyGaps"
];
const arrays = ["shotStarts", "observedFaceBoxes", ...spans];
async function facePageDigest(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(
    new Uint8Array(hash),
    (b) => b.toString(16).padStart(2, "0")
  ).join("");
}
function* records(doc, fields) {
  for (const field of fields) {
    if (field === "shotStarts") {
      const frames = doc.shotStarts;
      for (let i = 0; i < frames.length; i += 256)
        yield [field, "values", frames.slice(i, i + 256)];
    } else if (field === "observedFaceBoxes") {
      for (const boxes of doc.observedFaceBoxes) {
        yield [field, "frame", boxes.slice(0, 256)];
        for (let i = 256; i < boxes.length; i += 256)
          yield [field, "more", boxes.slice(i, i + 256)];
      }
    } else
      for (const span of doc[field]) {
        const { boxes, recoveredPrefix, ...meta } = span;
        yield [field, "span", meta];
        for (let i = 0; i < boxes.length; i += 256)
          yield [field, "more", boxes.slice(i, i + 256)];
        if (recoveredPrefix) {
          const { boxes: prefix, ...metadata } = recoveredPrefix;
          yield [field, "prefix", metadata];
          for (let i = 0; i < prefix.length; i += 256)
            yield [field, "more", prefix.slice(i, i + 256)];
        }
      }
  }
}
async function writeFacePages(doc, write, signal) {
  const columns = arrays.filter((k) => doc[k] !== void 0);
  const header = { ...doc };
  for (const k of columns) Reflect.deleteProperty(header, k);
  const pages = [], encoder = new TextEncoder();
  const written = /* @__PURE__ */ new Set();
  let lines = [], size = 2;
  async function flush() {
    const bytes = encoder.encode("[" + lines.join(",") + "]");
    const id = await facePageDigest(bytes);
    if (!written.has(id)) {
      const compressed = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
      const packed = new Uint8Array(await new Response(compressed).arrayBuffer());
      signal.throwIfAborted();
      await write("pages/" + id + ".json.gz", packed);
      written.add(id);
    }
    pages.push(id);
    lines = [];
    size = 2;
  }
  for (const record of records(doc, columns)) {
    signal.throwIfAborted();
    const line = JSON.stringify(record), length = encoder.encode(line).length + 1;
    if (length + 2 > facePageBytes) throw Error("Face analysis record exceeds the supported size");
    if (size + length > facePageBytes) await flush();
    lines.push(line);
    size += length;
  }
  if (lines.length) await flush();
  signal.throwIfAborted();
  return { format: "selects-face-pages-1+gzip", header, columns, pages };
}

module.exports = { writeFacePages };
