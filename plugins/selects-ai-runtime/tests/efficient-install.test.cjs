"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  trackingPackages,
  treeDigest,
} = require("../lib/efficient-install.cjs");
const assets = require("../lib/efficient-assets.json");

test("use one ONNX export on both platforms, including the CPU fallback", () => {
  const mac = assets["darwin-arm64"];
  const legacy = assets["darwin-arm64-legacy"];
  const win = assets["win32-x64"];
  for (const [kernel, packs, provider] of [
    ["21.0.0", legacy, "cpu"],
    ["22.1.0", legacy, "cpu"],
    ["23.5.0", mac, "cpu"],
    ["24.0.0", mac, "coreml"],
  ]) {
    assert.deepEqual(trackingPackages("darwin-arm64", kernel), {
      ...packs,
      provider,
    });
  }
  assert.deepEqual(trackingPackages("win32-x64"), {
    ...win,
    provider: "directml",
  });
  assert.throws(() => trackingPackages("darwin-x64"));
  assert.deepEqual(mac.onnx.files.models, win.onnx.files.models);
  assert.deepEqual(mac.onnx.files.models, legacy.onnx.files.models);
  assert.equal(mac.base.files.onnxruntime, undefined);
  assert.notEqual(mac.base.files.numpy.sha256, legacy.base.files.numpy.sha256);
  assert.notEqual(
    mac.onnx.files.onnxruntime.sha256,
    legacy.onnx.files.onnxruntime.sha256,
  );
  for (const platform of [mac, legacy, win]) {
    for (const pack of Object.values(platform)) {
      assert.match(pack.sha256, /^[a-f0-9]{64}$/);
      for (const item of Object.values(pack.files)) {
        assert.match(item.sha256, /^[a-f0-9]{64}$/);
        assert.ok(item.size > 0 && Number.isSafeInteger(item.size));
        assert.equal(new URL(item.url).protocol, "https:");
      }
    }
  }
});

test("cache verification covers relative names, extra modules, contents, links and cancellation", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "selects-model-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const file = path.join(dir, "model"),
    other = path.join(dir, "injected.py");
  fs.writeFileSync(file, "clean");
  const digest = treeDigest(dir);
  fs.renameSync(file, other);
  assert.notEqual(treeDigest(dir), digest);
  fs.renameSync(other, file);
  fs.writeFileSync(other, "");
  assert.notEqual(treeDigest(dir), digest);
  fs.unlinkSync(other);
  assert.equal(treeDigest(dir), digest);
  fs.writeFileSync(file, "dirty");
  assert.notEqual(treeDigest(dir), digest);
  assert.throws(() => treeDigest(dir, AbortSignal.abort()), {
    name: "AbortError",
  });
  fs.linkSync(file, other);
  assert.throws(() => treeDigest(dir), /Invalid tracking cache/);
  if (process.platform !== "win32") {
    fs.unlinkSync(other);
    fs.symlinkSync(file, other);
    assert.throws(() => treeDigest(dir), /Invalid tracking cache/);
  }
});
