"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { collectTool } = require("./process.cjs");
const { ensureCacheDirectory } = require("./runtime-cache.cjs");
const { downloadAsset } = require("./runtime-download.cjs");
const { extractRuntimeTar } = require("./runtime-tar.cjs");
const assets = require("./efficient-assets.json");
const platform = process.platform + "-" + process.arch;
const windows = process.platform === "win32";
const python = windows ? "python/python.exe" : "python/bin/python3.12";
const installer = path.join(__dirname, "../efficient/install.py");

// The expected digest is in the pinned snapshot, never in a mutable ready file.
// Hash every importable file, including extra files injected into the cache.
function treeDigest(root, signal) {
  const sha = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  function visit(relative) {
    signal?.throwIfAborted();
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(file).sort())
        visit(relative ? relative + "/" + entry : entry);
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1)
      throw Error("Invalid tracking cache entry");
    sha.update(relative + "\0" + stat.size + "\0");
    const fd = fs.openSync(file, "r");
    try {
      let size;
      while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)))
        sha.update(buffer.subarray(0, size));
    } finally {
      fs.closeSync(fd);
    }
  }
  visit("");
  return sha.digest("hex");
}

function installed(dir, expected, signal) {
  try {
    return treeDigest(dir, signal) === expected;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

// Only expand byte-verified CPython archives using the OS archive reader.
// On macOS the installer packs the stdlib before discarding the build tree.
async function bootstrap(archive, stage, out, signal) {
  const tar = windows
    ? path.join(process.env.SystemRoot, "System32/tar.exe")
    : "/usr/bin/tar";
  const target = windows ? out : stage;
  const dir = path.join(out, "python");
  await fsp.mkdir(dir);
  const args = windows
    ? ["-xf", archive, "-C", dir]
    : [
        "-xf",
        archive,
        "-C",
        stage,
        "--exclude",
        "site-packages",
        "python/bin/python3.12",
        "python/lib/python3.12",
      ];
  await collectTool(tar, args, { signal });
  if (!windows) {
    await fsp.mkdir(path.join(dir, "bin"));
    await fsp.mkdir(path.join(dir, "lib/python3.12/lib-dynload"), {
      recursive: true,
    });
    await fsp.copyFile(path.join(stage, python), path.join(out, python));
    await fsp.chmod(path.join(out, python), 0o755);
  }
  return path.join(target, python);
}

async function unpack(pack, stage, out, executable, options) {
  const wheels = [];
  for (const [key, asset] of Object.entries(pack.files)) {
    const archive = await downloadAsset(
      asset,
      path.join(stage, key + ".archive"),
      {
        ...options,
        step: "download-tracker-" + key,
      },
    );
    if (key === "python") {
      executable = await bootstrap(archive, stage, out, options.signal);
    } else if (key === "models" || key === "native") {
      await extractRuntimeTar(archive, out, () => true, {
        signal: options.signal,
      });
    } else {
      wheels.push(archive);
    }
  }
  if (wheels.length)
    await collectTool(
      executable,
      ["-IBS", "-X", "utf8", installer, out, ...wheels],
      options,
    );
}

async function install(cache, pack, executable, options) {
  const { signal } = options;
  const root = await ensureCacheDirectory(cache, "efficient");
  const destination = path.join(root, pack.sha256.slice(0, 20));
  if (installed(destination, pack.sha256, signal)) return destination;
  const stage = await fsp.mkdtemp(path.join(root, ".install-"));
  try {
    const out = await ensureCacheDirectory(stage, "out");
    await unpack(pack, stage, out, executable, options);
    signal?.throwIfAborted();
    if (!installed(out, pack.sha256, signal))
      throw Error("Tracking installation failed verification");
    // A prewarm and a request can arrive at the same time.
    if (installed(destination, pack.sha256, signal)) return destination;
    const existing = await fsp.lstat(destination).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (existing) {
      if (!existing.isDirectory())
        throw Error("Invalid tracking cache directory");
      await fsp.rename(destination, path.join(stage, "damaged"));
    }
    try {
      await fsp.rename(out, destination);
    } catch (error) {
      if (!installed(destination, pack.sha256, signal)) throw error;
    }
    return destination;
  } finally {
    await fsp.rm(stage, { recursive: true, force: true });
  }
}

function trackingPackages(host = platform, release = os.release()) {
  if (host === "win32-x64") return { ...assets[host], provider: "directml" };
  if (host !== "darwin-arm64") throw Error("Unsupported tracking platform");
  const kernel = parseInt(release, 10);
  // macOS 12–13 need compatible builds of both NumPy and ONNX Runtime.
  // The arm64-only ONNX wheel labeled 13.0 actually targets 13.4.
  if (kernel < 23) return { ...assets["darwin-arm64-legacy"], provider: "cpu" };
  return { ...assets[host], provider: kernel >= 24 ? "coreml" : "cpu" };
}

async function preparePrecise(cache, options, override) {
  const packs = trackingPackages();
  const provider = override ?? packs.provider;
  const home = await install(cache, packs.base, null, options);
  const executable = path.join(home, python);
  const pack = provider === "coreml" ? packs.coreml : packs.onnx;
  const model = await install(cache, pack, executable, options);
  return { home, model, executable, provider };
}

module.exports = { preparePrecise, trackingPackages, treeDigest, unpack };
