"use strict";
function trackingFrameSize(displayWidth, displayHeight, region) {
  const longEdge = Math.max(displayWidth, displayHeight);
  const shortTargetEdge = Math.min(
    region.width * displayWidth,
    region.height * displayHeight,
  );
  const scale = Math.min(
    1,
    1920 / longEdge,
    Math.max(960 / longEdge, 24 / shortTargetEdge),
  );
  const width = Math.max(1, Math.round(displayWidth * scale));
  return {
    width,
    height: Math.max(1, Math.round((width * displayHeight) / displayWidth)),
  };
}

module.exports = { trackingFrameSize };
