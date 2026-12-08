"use strict";
// Sample displayed RGB pixels at pixel centers, aligning both eyes to the
// same 16x20 portrait grid regardless of scale and head tilt.
const { alignedFace } = require("./sface.cjs");
const { torsoColor } = require("./same-shot-face-links.cjs");
function portraitFrame(rgb, width, height, encode) {
  function channel(x, y, c) {
    x = Math.min(width - 1, Math.max(0, x - 0.5));
    y = Math.min(height - 1, Math.max(0, y - 0.5));
    const l = Math.floor(x),
      t = Math.floor(y),
      r = Math.min(width - 1, l + 1),
      b = Math.min(height - 1, t + 1);
    const a = x - l,
      d = y - t;
    return (
      (1 - d) *
        ((1 - a) * rgb[(t * width + l) * 3 + c] +
          a * rgb[(t * width + r) * 3 + c]) +
      d *
        ((1 - a) * rgb[(b * width + l) * 3 + c] +
          a * rgb[(b * width + r) * 3 + c])
    );
  }
  return {
    torsoColor(box, depth) {
      return torsoColor(box, width, height, channel, depth);
    },
    alignedFace(face) {
      return alignedFace(face.landmarks, channel);
    },
    signature(face) {
      const [a, b] = face.landmarks ?? [];
      if (!a || !b || Math.hypot(b.x - a.x, b.y - a.y) < 6) return;
      const values = Float32Array.from({ length: 320 }, (_, i) => {
        const u = ((i % 16) + 0.5 - 8) / 8,
          v = (Math.floor(i / 16) + 0.5 - 7) / 8;
        const x = (a.x + b.x) / 2 + u * (b.x - a.x) - v * (b.y - a.y),
          y = (a.y + b.y) / 2 + u * (b.y - a.y) + v * (b.x - a.x);
        return (
          0.299 * channel(x, y, 0) +
          0.587 * channel(x, y, 1) +
          0.114 * channel(x, y, 2)
        );
      });
      const mean = values.reduce((s, v) => s + v, 0) / 320,
        norm = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0));
      if (norm >= 8 * Math.sqrt(320))
        return values.map((v) => (v - mean) / norm);
    },
    async portrait([x, y, r, b]) {
      const side = Math.max((r - x) * width, (b - y) * height) * 1.2;
      const crop = Uint8Array.from({ length: 64 * 64 * 3 }, (_, i) => {
        const pix = Math.floor(i / 3),
          u = ((pix % 64) + 0.5) / 64 - 0.5,
          v = (Math.floor(pix / 64) + 0.5) / 64 - 0.5;
        return Math.round(
          channel(
            ((x + r) * width) / 2 + u * side,
            ((y + b) * height) / 2 + v * side,
            i % 3,
          ),
        );
      });
      const samples = Uint8Array.from({ length: 256 }, (_, i) => {
        const x = 8 + (i % 16) * 3,
          y = 8 + Math.floor(i / 16) * 3;
        let luma = 0;
        for (let dy = 0; dy < 3; dy++)
          for (let dx = 0; dx < 3; dx++) {
            const at = ((y + dy) * 64 + x + dx) * 3;
            luma += crop[at] + 2 * crop[at + 1] + crop[at + 2];
          }
        return Math.round(luma / 36);
      });
      return {
        image: await encode(crop),
        feature: btoa(String.fromCharCode(...samples)),
      };
    },
  };
}
module.exports = { portraitFrame };
