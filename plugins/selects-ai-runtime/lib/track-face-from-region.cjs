"use strict";
const { trackFaceMotion } = require("./face-motion-track.cjs");
function upperBody([l, t, r, b]) {
  const width = r - l;
  return [
    Math.max(0, l - 0.65 * width),
    t,
    Math.min(1, r + 0.65 * width),
    Math.min(1, b + 1.65 * (b - t)),
  ];
}
async function followFace(
  source,
  frame,
  face,
  end,
  track,
  signal,
  region = "upperBody",
) {
  const body = region === "face" ? face : upperBody(face);
  if (region === "upperBody" && body[3] - body[1] < 1.25 * (face[3] - face[1]))
    return [];
  let firstAbsent = Infinity;
  const trace = await trackFaceMotion(
    source,
    { frame, box: body },
    end,
    async (request, abort) => {
      const result = await track(request, abort);
      for (const index of result?.absent ?? [])
        firstAbsent = Math.min(firstAbsent, index);
      return result;
    },
    signal,
  ).catch(() => {
    signal.throwIfAborted();
    return undefined;
  });
  if (!trace) return [];
  const boxes = [];
  for (let offset = 0; offset <= Math.abs(end - frame); offset++) {
    if (
      offset >= firstAbsent ||
      !trace.hasObservation(offset) ||
      trace.needsReview(offset)
    )
      break;
    const box = trace.boxAt(offset);
    boxes.push(
      face.map((edge, i) => {
        const axis = i % 2;
        const fraction = (edge - body[axis]) / (body[axis + 2] - body[axis]);
        return Math.max(
          0,
          Math.min(1, box[axis] + fraction * (box[axis + 2] - box[axis])),
        );
      }),
    );
  }
  return boxes;
}

module.exports = { followFace };
