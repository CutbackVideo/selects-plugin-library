'use strict';

// YOLOX nano (Megvii release 0.1.1rc0) input and output math: the letterbox the
// model was trained with, the grid decode of its raw output, and class-aware
// suppression. Pure functions, free of module loading.
const YOLOX_INPUT_SIZE = 416;
const YOLOX_STRIDES = [8, 16, 32];
const YOLOX_PAD_VALUE = 114;
const YOLOX_NMS_OVERLAP = 0.45;
const COCO_CLASSES = [
  'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
  'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow',
  'elephant', 'bear', 'zebra', 'giraffe', 'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee',
  'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard',
  'tennis racket', 'bottle', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple',
  'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch',
  'potted plant', 'bed', 'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard', 'cell phone',
  'microwave', 'oven', 'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase', 'scissors', 'teddy bear',
  'hair drier', 'toothbrush',
];
const ROW = 5 + COCO_CLASSES.length;

/** RGB frame to the model's BGR 0..255 tensor: scaled to fit, top-left, grey padding. */
function rgbToYoloxBlob(rgb, width, height, out) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || rgb.length !== width * height * 3) throw new Error('Invalid RGB frame');
  const size = YOLOX_INPUT_SIZE;
  const ratio = Math.min(size / width, size / height);
  const contentWidth = Math.max(1, Math.min(size, Math.floor(width * ratio)));
  const contentHeight = Math.max(1, Math.min(size, Math.floor(height * ratio)));
  const plane = size * size;
  const data = out?.length === 3 * plane ? out : new Float32Array(3 * plane);
  data.fill(YOLOX_PAD_VALUE);
  const scaleX = width / contentWidth;
  const scaleY = height / contentHeight;
  for (let y = 0; y < contentHeight; y += 1) {
    const sy = Math.max(0, Math.min(height - 1, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(height - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < contentWidth; x += 1) {
      const sx = Math.max(0, Math.min(width - 1, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx), x1 = Math.min(width - 1, x0 + 1), fx = sx - x0;
      const p00 = (y0 * width + x0) * 3, p01 = (y0 * width + x1) * 3;
      const p10 = (y1 * width + x0) * 3, p11 = (y1 * width + x1) * 3;
      const target = y * size + x;
      for (let channel = 0; channel < 3; channel += 1) {
        const upper = rgb[p00 + channel] * (1 - fx) + rgb[p01 + channel] * fx;
        const lower = rgb[p10 + channel] * (1 - fx) + rgb[p11 + channel] * fx;
        data[(2 - channel) * plane + target] = Math.round(upper * (1 - fy) + lower * fy);
      }
    }
  }
  return { data, ratio, contentWidth, contentHeight };
}

let anchors;
function yoloxAnchors() {
  if (anchors) return anchors;
  anchors = [];
  for (const stride of YOLOX_STRIDES) {
    const cells = YOLOX_INPUT_SIZE / stride;
    for (let y = 0; y < cells; y += 1) for (let x = 0; x < cells; x += 1) anchors.push([x, y, stride]);
  }
  return anchors;
}

function overlap(a, b) {
  const w = Math.min(a.xmax, b.xmax) - Math.max(a.xmin, b.xmin);
  const h = Math.min(a.ymax, b.ymax) - Math.max(a.ymin, b.ymin);
  if (w <= 0 || h <= 0) return 0;
  const area = r => (r.xmax - r.xmin) * (r.ymax - r.ymin);
  return (w * h) / (area(a) + area(b) - w * h);
}

/**
 * Raw output rows [cx, cy, log w, log h, objectness, 80 class scores] to boxes in
 * display pixels, each with its best class, kept at `scoreThreshold` and above.
 * A box suppresses only weaker boxes of its own class.
 */
function decodeYolox(output, ratio, width, height, scoreThreshold) {
  const grid = yoloxAnchors();
  if (output.length !== grid.length * ROW) throw new Error('YOLOX output shape differs from the pinned COCO model');
  const found = [];
  for (let i = 0; i < grid.length; i += 1) {
    const at = i * ROW;
    const objectness = output[at + 4];
    if (objectness < scoreThreshold) continue;
    let best = 0, bestScore = output[at + 5];
    for (let c = 1; c < COCO_CLASSES.length; c += 1) if (output[at + 5 + c] > bestScore) { best = c; bestScore = output[at + 5 + c]; }
    const score = objectness * bestScore;
    if (score < scoreThreshold) continue;
    const [gx, gy, stride] = grid[i];
    const cx = (output[at] + gx) * stride, cy = (output[at + 1] + gy) * stride;
    const w = Math.exp(output[at + 2]) * stride, h = Math.exp(output[at + 3]) * stride;
    const box = {
      xmin: Math.max(0, (cx - w / 2) / ratio), ymin: Math.max(0, (cy - h / 2) / ratio),
      xmax: Math.min(width, (cx + w / 2) / ratio), ymax: Math.min(height, (cy + h / 2) / ratio),
    };
    if (box.xmax - box.xmin < 1 || box.ymax - box.ymin < 1) continue;
    found.push({ class: COCO_CLASSES[best], score: Math.min(1, score), box });
  }
  found.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const candidate of found) {
    if (kept.some(k => k.class === candidate.class && overlap(k.box, candidate.box) >= YOLOX_NMS_OVERLAP)) continue;
    kept.push(candidate);
  }
  return kept;
}

module.exports = { YOLOX_INPUT_SIZE, YOLOX_PAD_VALUE, COCO_CLASSES, rgbToYoloxBlob, decodeYolox, overlap };
