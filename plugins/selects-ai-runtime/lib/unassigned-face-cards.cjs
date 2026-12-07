"use strict";
const { measuredFaceGaps } = require("./measured-face-gaps.cjs");
const { faceBoxOverlap, paddedFaceBox } = require("./clip-face-analysis.cjs");
const { boxesByFrame } = require("./face-track-evidence.cjs");

// A detector hit repeated on the editing clock is still just one picture.
function portraitIndex(observations, times, first) {
  let best = -1;
  let previousTime,
    previousQualified = false,
    repeated = false;
  for (const [i, hit] of observations.entries()) {
    const time = times[first + i];
    if (time === previousTime) continue;
    if (hit.portraitMeasurement) {
      if (previousQualified && time - previousTime <= 0.18) repeated = true;
      if (best < 0 || hit.score > observations[best].score) best = i;
    }
    previousQualified = hit.portraitMeasurement;
    previousTime = time;
  }
  return repeated ? best : -1;
}

// Existing cards and their verified continuations already own some of these
// measurements. Only an uninterrupted, independently supported remainder gets a card.
function unassignedFaceCards(
  candidates,
  established,
  recovered,
  observationsByFrame,
  times,
  width,
  height,
) {
  if (!candidates.length) return [];
  const claimed = boxesByFrame([
    ...recovered.appearances,
    ...(recovered.continuations ?? []),
  ]);
  const hasOwner = (frame, box) => {
    const padded = paddedFaceBox(box, width, height);
    return claimed
      .get(frame)
      ?.some((other) => faceBoxOverlap(other, padded) >= 0.65);
  };
  const result = [];
  for (const { first, observations } of candidates) {
    let start = 0;
    for (let i = 0; i <= observations.length; i++) {
      if (i < observations.length && !hasOwner(first + i, observations[i].box))
        continue;
      if (i > start) {
        const run = observations.slice(start, i);
        const frame = first + start;
        const best = portraitIndex(run, times, frame);
        if (best >= 0)
          result.push({
            first: frame,
            boxes: run.map((hit) => hit.box),
            portraitFrame: frame + best,
            portraitBox: run[best].box,
          });
      }
      start = i + 1;
    }
  }
  // At the boundary between two cards, retain a measured intervening
  // picture on one side. This never joins the identities of the endpoints.
  if (result.length) {
    const gaps = measuredFaceGaps(
      [...established, ...result],
      observationsByFrame,
      times,
      undefined,
      new Set(result),
    );
    for (const { owner, first, boxes } of gaps) {
      if (boxes.some((box, i) => hasOwner(first + i, box))) continue;
      if (first < owner.first) {
        owner.first = first;
        owner.boxes = boxes.concat(owner.boxes);
      } else owner.boxes = owner.boxes.concat(boxes);
    }
  }
  return result;
}

// Assign these shot-local fragments independent IDs after the normal identity
// and motion passes. A low-confidence fragment cannot merge two known people.
async function appendUnassignedCards(appearances, cards, readPictures, signal) {
  if (!cards.length) return;
  let next =
    appearances.reduce((largest, a) => Math.max(largest, a.person), -1) + 1;
  const byFrame = new Map();
  for (const { first, boxes, portraitFrame, portraitBox } of cards) {
    const item = { first, boxes, person: next++, independentCard: true };
    appearances.push(item);
    const requests = byFrame.get(portraitFrame) ?? [];
    requests.push({ item, portraitBox });
    byFrame.set(portraitFrame, requests);
  }
  for await (const [frame, picture] of readPictures(
    [...byFrame.keys()].sort((a, b) => a - b),
  )) {
    signal.throwIfAborted();
    if (!picture) continue;
    for (const { item, portraitBox } of byFrame.get(frame)) {
      const portrait = await picture.portrait(portraitBox);
      // Display the crop without offering it as identity evidence in another clip.
      if (portrait) item.portrait = portrait.image;
    }
  }
}
module.exports = { portraitIndex, unassignedFaceCards, appendUnassignedCards };
