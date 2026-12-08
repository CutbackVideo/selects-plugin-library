"use strict";
const { unassignedFaceCards, appendUnassignedCards } = require("./unassigned-face-cards.cjs");
const { normalizeFaceSamples, groupFaceAppearances } = require("./face-appearances.cjs");
const { groupFacePortraits } = require("./group-face-portraits.cjs");
const { recoverClipFaceCoverage } = require("./recover-clip-face-coverage.cjs");
const { recoverUpperBodyGaps } = require("./recover-upper-body-gaps.cjs");
const { independentFaceCoverage } = require("./independent-face-coverage.cjs");
const { FACE_DETECTION_VERSION } = require("./clip-face-analysis.cjs");
const { matchFaceSubjects } = require("./match-face-subjects.cjs");
const workflow = require("./object-tracker-face-workflow.cjs");

const stages = {
  normalizeFaceSamples,
  unassignedFaceCards,
  appendUnassignedCards,
  groupFaceAppearances,
  groupFacePortraits,
  recoverClipFaceCoverage,
  recoverUpperBodyGaps,
  independentFaceCoverage,
  FACE_DETECTION_VERSION,
  matchFaceSubjects,
};

function analyzeFaces(input, services) {
  return workflow.analyzeFaces(input, { ...services, stages });
}

module.exports = { analyzeFaces };
