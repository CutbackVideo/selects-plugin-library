# Building the desktop Object Tracker assets

These are maintainer tools. Keep their dependencies and outputs outside the installed plugin and Git. The app uses `prepare.cjs` and never runs the converter, compiler or package manager. Use a clean checkout and separate work directories.

## Convert the checkpoint

Use [EfficientTAM at abcd061](https://github.com/yformer/EfficientTAM/tree/abcd061ebd3cc6e7527d152d75b890126aaa53f6) and the upstream Ti-512 checkpoint. The exporter checks SHA-256 before loading it. The tested build used Python 3.12, PyTorch 2.8.0, torchvision 0.23.0, Hydra 1.3.2, NumPy 2.2.6, coremltools 9.0 and ONNX 1.19.1. For Core ML, use an Apple silicon Mac with MPS available to PyTorch and Xcode command line tools. Pin NumPy to 2.2.6 in the converter environment. The output directories must be new.

```sh
python export.py coreml "$CHECKPOINT" "$WORK/coreml"
python export.py onnx "$CHECKPOINT" "$WORK/onnx"
python package.py coreml "$WORK/coreml" "$WORK/coreml.tgz"
python package.py onnx "$WORK/onnx" "$WORK/onnx.tgz"
```

The two exports share the image encoder, memory attention, mask decoder, memory writer and constants. The history input is bounded to 7 spatial records, up to 4 seed and anchor pointers and 15 recent object pointers. Each pointer occupies 4 tokens. ONNX accepts a variable length. Core ML takes one fixed 7,264-token input to prevent allocations from accumulating for each new shape. A separate length tells it exactly where to slice before attention. This preserves the original FP16 operations and avoids attention on padding. Lengths are multiples of four and exactly representable in this range. Confirm both prompt lengths, several memory lengths, hidden frames and recovery with the same labeled videos. Compare the scores and the actual saved coordinates. Upstream interpolates the positional grid differently when MPS is available. The Core ML encoder keeps the bilinear MPS behavior. The ONNX exporter pins bicubic interpolation, as on the original CPU build. Both the grid and FP16 rounding can affect mask boundaries.

## Build the macOS adapter

Use an empty directory on the build machine. Copy `CoreTracking.m`, `build.sh` and `build-opencv.sh` there first. Use a matching standalone arm64 CPython 3.12 build with headers and NumPy 2 headers. The image-only extension targets macOS 12 and the Core ML adapter targets macOS 15. The scripts use clang, CMake 3.31, Ninja and the [opencv-python 4.12.0.88 source distribution](https://pypi.org/project/opencv-python/4.12.0.88/).

```sh
sh build.sh
sh build-opencv.sh "$SOURCE_ARCHIVE" "$PYTHON_ROOT" "$SITE_PACKAGES"
codesign --verify CoreTracking.dylib
codesign --verify cv2.cpython-312-darwin.so
python "$TOOLS/package.py" native "$PWD" "$WORK/native.tgz"
```

Verify signatures and the current distribution policy before publishing. Ad hoc signatures used in local tests establish integrity only. Review new binary dependencies, including the license blocks extracted into `OpenCV-NOTICES.txt`, whenever the configuration changes. Check the embedded third-party terms in the selected OpenCV modules as well as the top-level licenses.

## Pin a new version

1. Review all three archives with `tar -tzf`. They contain an explicit allowlist, modification notices and licenses. Exclude training files, media, test cases and local paths.
2. Use a new immutable release path. Core ML compilation can change metadata such as conversion dates even for identical weights. Always hash the exact archives tested. For each asset in `lib/efficient-assets.json` record the exact HTTPS URL, byte length and SHA-256. Download interpreter and wheel distributions from the listed upstreams. Avoid mirroring them.
3. Use the exported `unpack` and `treeDigest` functions from `lib/efficient-install.cjs` in a disposable cache on each target OS. Review the installed files and record the full tree digest for each pack. The digest includes every file name, size and byte in sorted directory order. Changing the interpreter affects all packs that use it. A checksum mismatch must fail closed.
4. Verify a clean install from the release, offline reuse, damaged files, cancellation and CPU retry. Exercise both manual tracking modes and a face correction from the same client revision. Keep the previous release available for clients pinned to earlier versions.
