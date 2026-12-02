"use strict";
const { faceBoxOverlap } = require("./clip-face-analysis.cjs");
const {
  matchPredictedFace,
  sameHead,
  intersect,
} = require("./face-measurement-match.cjs");
const { MAX_CONTINUATION_SECONDS } = require("./continue-face-coverage.cjs");
const { followFace } = require("./track-face-from-region.cjs");
/** Two recent sightings establish the subject. Face and upper-body CSRT must
 * independently support each new frame while the face detector is silent. */
async function continueMeasuredFaces(
  rows,
  times,
  occupied,
  people,
  source,
  track,
  signal,
) {
  const result = [];
  const reach = Math.floor(source.fps * MAX_CONTINUATION_SECONDS);
  for (const step of [1, -1]) {
    let remaining = Math.min(60, Math.ceil(times.length / source.fps) * 4);
    for (let f = 1; f + 1 < rows.length && remaining > 0; f++) {
      signal.throwIfAborted();
      const adjacent = f - step;
      if ((times[f] - times[adjacent]) * step <= 0) continue;
      for (const face of rows[f]) {
        const previous = matchPredictedFace(face, rows[adjacent]);
        if (!previous || matchPredictedFace(previous, rows[f]) !== face)
          continue;
        if (occupied.get(f + step)?.some((b) => sameHead(b, face))) continue;
        const ids = new Set([
          ...people(adjacent, previous),
          ...people(f, face),
        ]);
        if (ids.size > 1) continue;
        let end = f;
        while (
          Math.abs(end - f) < reach &&
          (times[end + step] - times[end]) * step > 0 &&
          !rows[end + step].some((b) => intersect(b, face))
        )
          end += step;
        if (end === f) continue;
        // Extend backwards only into a hole with a nearby earlier sighting.
        if (step < 0) {
          const earlier =
            rows[end - 1]?.filter((box) => intersect(face, box)) ?? [];
          if (
            earlier.length !== 1 ||
            new Set([...ids, ...people(end - 1, earlier[0])]).size > 1
          )
            continue;
        }
        if (remaining-- <= 0) break;
        const body = await followFace(source, f, face, end, track, signal);
        if (body.length < 2) continue;
        const head = await followFace(
          source,
          f,
          face,
          f + step * (body.length - 1),
          track,
          signal,
          "face",
        );
        const boxes = [];
        for (let i = 1; i < head.length; i++) {
          const a = head[i],
            b = body[i];
          if (faceBoxOverlap(a, b) < 0.55) break;
          const box = [
            Math.min(a[0], b[0]),
            Math.min(a[1], b[1]),
            Math.max(a[2], b[2]),
            Math.max(a[3], b[3]),
          ];
          // A turning face can extend sideways beyond its last upright ellipse.
          // Bound the extra width by the measured face diagonal in pixel space.
          const width = (box[2] - box[0]) * source.displayWidth;
          const height = (box[3] - box[1]) * source.displayHeight;
          const side =
            Math.min((Math.hypot(width, height) - width) / 2, width / 4) /
            source.displayWidth;
          box[0] = Math.max(0, box[0] - side);
          box[2] = Math.min(1, box[2] + side);
          if (
            rows[f + step * i].some((other) => intersect(other, box)) ||
            occupied.get(f + step * i)?.some((other) => sameHead(other, box))
          )
            break;
          boxes.push(box);
        }
        if (!boxes.length) continue;
        const first = step > 0 ? f + 1 : f - boxes.length;
        if (step < 0) boxes.reverse();
        result.push({
          first,
          boxes,
          left: step > 0 ? previous : face,
          right: step > 0 ? face : previous,
          anchorFrames: [Math.min(f, adjacent), Math.max(f, adjacent)],
          person: ids.values().next().value,
        });
        boxes.forEach((box, i) => {
          const frame = first + i,
            row = occupied.get(frame) ?? [];
          row.push(box);
          occupied.set(frame, row);
        });
      }
    }
  }
  return result;
}

module.exports = { continueMeasuredFaces };
