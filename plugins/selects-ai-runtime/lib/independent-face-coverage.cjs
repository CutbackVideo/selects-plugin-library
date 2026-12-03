"use strict";
const { faceBoxOverlap } = require("./face-appearances.cjs");
const { adjacentSourceFrames } = require("./face-coverage-only.cjs");
function independentFaceCoverage(supplemental, primary, sourceTimes) {
  return supplemental.flatMap((faces, first) => {
    if (!faces.length) return [];
    const peers = [...primary[first]];
    for (const neighbor of adjacentSourceFrames(sourceTimes, first))
      peers.push(...supplemental[neighbor]);
    const accepted = [];
    for (const { box, score } of [...faces].sort((a, b) => b.score - a.score)) {
      if (
        score < 0.62 &&
        !peers.some((peer) => faceBoxOverlap(peer.box, box) >= 0.35)
      )
        continue;
      if (accepted.some((span) => faceBoxOverlap(span.boxes[0], box) >= 0.5))
        continue;
      accepted.push({ first, boxes: [box] });
    }
    return accepted;
  });
}

module.exports = { independentFaceCoverage };
