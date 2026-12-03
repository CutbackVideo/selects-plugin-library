"use strict";
// Canonical eye, nose and mouth positions used by OpenCV FaceRecognizerSF.
const template = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];
const centerX = template.reduce((sum, p) => sum + p[0], 0) / 5;
const centerY = template.reduce((sum, p) => sum + p[1], 0) / 5;

function alignedFace(landmarks, channel) {
  if (landmarks?.length !== 5) return;
  const [left, right] = landmarks;
  if (Math.hypot(right.x - left.x, right.y - left.y) < 6) return;
  const mx = landmarks.reduce((sum, p) => sum + p.x, 0) / 5;
  const my = landmarks.reduce((sum, p) => sum + p.y, 0) / 5;
  let dot = 0,
    cross = 0,
    variance = 0;
  for (const [i, [tx, ty]] of template.entries()) {
    const x = landmarks[i].x - mx,
      y = landmarks[i].y - my;
    dot += x * (tx - centerX) + y * (ty - centerY);
    cross += x * (ty - centerY) - y * (tx - centerX);
    variance += x * x + y * y;
  }
  // Invert the least-squares source-to-template similarity transform.
  const inverse = variance / (dot * dot + cross * cross);
  const a = dot * inverse,
    b = cross * inverse;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return;
  const pixels = 112 * 112;
  const rgb = new Float32Array(3 * pixels);
  for (let i = 0; i < pixels; i++) {
    const u = (i % 112) - centerX,
      v = Math.floor(i / 112) - centerY;
    const x = mx + a * u + b * v + 0.5,
      y = my - b * u + a * v + 0.5;
    for (let c = 0; c < 3; c++) rgb[c * pixels + i] = channel(x, y, c);
  }
  return rgb;
}

async function faceEmbedding(ort, session, pixels) {
  if (!pixels) return;
  const input = new ort.Tensor("float32", pixels, [1, 3, 112, 112]);
  let output;
  try {
    output = (await session.run({ [session.inputNames[0]]: input }))[
      session.outputNames[0]
    ];
    const norm = Math.hypot(...output.data);
    if (norm > 0 && Number.isFinite(norm))
      return Float32Array.from(output.data, (v) => v / norm);
  } finally {
    input.dispose();
    output?.dispose();
  }
}
module.exports = { alignedFace, faceEmbedding };
