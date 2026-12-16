# Third-party provenance

This source package includes the Light-ASD AVA and NanoTrack V2 models with their upstream notices. It includes no ONNX Runtime native libraries, FFmpeg executable, test media or generated alpha files. The registered preparation entrypoint downloads exact upstream packages and original model files using the URLs and integrity values in `lib/runtime-assets.cjs` and `lib/webgpu-assets.cjs`. The earlier PoC used existing local copies. Mac WebGPU derives a channel-zero-padded RVM graph in memory from verified original bytes; its transform version and distinct SHA are recorded, and the original model is retained. Preserve upstream licenses and notices in any redistributed binary/model bundle.

| Component | Provenance / terms |
| --- | --- |
| YuNet `face_detection_yunet_2023mar.onnx` | [OpenCV Zoo model](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet), [MIT license](https://github.com/opencv/opencv_zoo/blob/main/models/face_detection_yunet/LICENSE), copyright Shiqi Yu. SHA-256 is pinned in `runtime.json`. |
| YuNet decoding and preprocessing conventions | Adapted from the existing Shorts/Quote runtime and [OpenCV FaceDetectorYN implementation](https://github.com/opencv/opencv/blob/4.x/modules/objdetect/src/face_detect.cpp), [Apache 2.0](https://github.com/opencv/opencv/blob/4.x/LICENSE). OpenCV contributors include Intel Corporation, OpenCV Foundation and OpenCV AI. |
| YOLOX nano `yolox_nano.onnx` (release 0.1.1rc0) | [YOLOX](https://github.com/Megvii-BaseDetection/YOLOX), [Apache-2.0 license](https://github.com/Megvii-BaseDetection/YOLOX/blob/main/LICENSE). Original release asset, downloaded during preparation and checked against the hash in `runtime.json`; not included in this package. The accompanying `licenses/Apache-2.0.txt` applies. |
| RVM MobileNetV3 FP32 ONNX | [Robust Video Matting](https://github.com/PeterL1n/RobustVideoMatting), [upstream GPL-3.0 license](https://github.com/PeterL1n/RobustVideoMatting/blob/master/LICENSE). Original and derived models remain external to the source package; WebGPU records its equivalent zero-padding transform separately. The web runtime downloads the unmodified original from Cutback's CDN copy (`static.cutback.video/assets/ai-runtime/rvm/v1.0.0/`, same SHA-256) because the release URL has no CORS, and derives the same padded model in the browser. Serving that copy is redistribution: GPL-3.0 review is still required. Model/distribution terms need to be resolved for a production package. |
| `onnxruntime-node` 1.30.0 | [Microsoft ONNX Runtime](https://github.com/microsoft/onnxruntime), [MIT license](https://github.com/microsoft/onnxruntime/blob/v1.30.0/LICENSE). Native distributions include additional third-party notices; preserve their notices when provisioning a bundle. |
| `onnxruntime-web` 1.30.0 | Same ONNX Runtime MIT terms; pinned native-WebGPU Asyncify WASM build, kept in the plugin dependency cache. Its protobuf codec uses pinned `protobufjs` and small transitive packages. The web runtime loads the npm package's `dist` files from jsDelivr (`cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0`), pinned by size and SHA-256: the WASM build for faces/speakers and the WebGPU build for matte. The browser RVM transform needs neither `protobufjs` nor the codec. |
| Dawn Node binding `webgpu` 0.6.2 | [Dawn Node package](https://github.com/dawn-gpu/node-webgpu), [Dawn BSD license](https://dawn.googlesource.com/dawn/+/refs/heads/main/LICENSE). Selected Mac native binding is cached without running package installation scripts. |
| Node.js 24.18.0 standalone Mac ARM64 executable | [Official release](https://nodejs.org/dist/v24.18.0/), [license and bundled notices](https://github.com/nodejs/node/blob/v24.18.0/LICENSE). Only the hash-verified executable and its LICENSE are extracted into the plugin cache; this does not install system Node or npm. |
| FFmpeg / FFprobe | Reuses the installed Selects build. [FFmpeg licensing](https://ffmpeg.org/legal.html) depends on the build configuration. This package distributes no binaries. |

SFace INT8 weights from [OpenCV Zoo](https://github.com/opencv/opencv_zoo/tree/f12e12798e8314f7c074a6656816c048dcc95b7a/models/face_recognition_sface) are downloaded and verified on first use under the Apache License 2.0. See `models/LICENSE.SFace.txt`.

## YuNet notice

MIT License

Copyright (c) 2020 Shiqi Yu

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## OpenCV-derived conventions

The YuNet decoding/preprocessing code incorporates Apache-2.0 OpenCV conventions. The accompanying `licenses/Apache-2.0.txt` applies to those derived portions. The independent test oracle uses OpenCV's implementation rather than this package's decoder. The full source package remains a private experiment; `package.json` does not grant rights to third-party assets.

## Light-ASD AVA export

Upstream: https://github.com/Junhua-Liao/Light-ASD at
`ed38c232de5efe0261dbd68627c0ade7cdfe14eb`.
Source `weight/pretrain_AVA_CVPR.model` SHA-256:
`d44bc3ea7baa8e0946fa3921311714a630ed8b90a1928fab0dbe30d918909317`.
Bundled `models/light-asd-ava.onnx` SHA-256:
`dfc69dc7c138cdd67ad1ee9b107808b17c142a21d641e2fa06260012d294fa63`.
The export includes the audiovisual classifier head and replaces the audio
4D-input MaxPool3d operation with its equivalent MaxPool2d for ONNX export.
See `experiments/active-speaker/export_onnx.py` at the repository root and
`models/LICENSE.Light-ASD.txt` for the retained upstream MIT license.

## Desktop Object Tracker workers

The macOS arm64 and Windows x64 CSRT executables are the OpenCV 4.12.0 / opencv_contrib workers from cutback-client commit 8575456fcf89e6b36919a8199be3d2854a7e7f0c. The static OpenCV build links the tracking, video, imgproc and core components. See native/CMakeLists.txt and licenses/OpenCV-LICENSE.txt. The arm64 face_coverage executable is built from native/face_coverage.swift with swiftc -O -target arm64-apple-macos12 and uses Apple system frameworks. Exact release digests are in native/bin-sha256.json. Source snapshots are commit-scoped. Desktop face preparation verifies the platform workers before use.

Desktop fast manual regions and face coverage recovery use OpenCV 4.12.0 TrackerNano and the original [NanoTrack V2 ONNX pair](https://github.com/HonglinChu/SiamTrackers/tree/248663fde6bf7c40190cf10ee396d5662919ecd3/NanoTrack/models/nanotrackv2). The upstream NanoTrack license is in models/LICENSE.NanoTrack.txt. Apply native/nanotrack/opencv-4.12-region-crop.patch to the OpenCV 4.12.0 source tree before building its static libraries for NanoTrack. The patch reads the worker’s contiguous BGR frame directly and pads only the search crop. The native workers are built from native/nanotrack against static OpenCV video, dnn, imgproc and core with bundled protobuf and zlib. The macOS arm64 build targets macOS 12. The Windows x64 build uses LLVM-MinGW with the Universal CRT. Checksums for both weights and executables are in native/bin-sha256.json.

The desktop face-analysis worker additionally links the OpenCV 4.12.0 objdetect component for FaceDetectorYN and uses the video component for DIS optical flow. It reads the same verified YuNet model bytes as the CPU ONNX fallback.

## Accurate desktop object tracking

The runtime sources and the downloadable exports are separate. `lib/efficient-assets.json` records the exact URLs, sizes and checksums. Each model archive carries an [Apache 2.0 license](licenses/Apache-2.0.txt), attribution, the original checkpoint digest and a description of the conversion.

- [EfficientTAM](https://github.com/yformer/EfficientTAM/tree/abcd061ebd3cc6e7527d152d75b890126aaa53f6) from Meta Platforms and contributors. Its [license section](https://github.com/yformer/EfficientTAM#license) covers the code and checkpoint under Apache 2.0. Cutback converts `efficienttam_ti_512x512.pt` into four graphs and prompt constants. The Core ML export uses FP16, the ONNX export FP32. The host runs its own video reader, bounded memory, sampling and visibility logic.
- [DAM4SAM](https://github.com/jovanavidenovic/DAM4SAM/tree/aad389b85c224bd408da8923e8fcb96410cf7e30), Jovana Videnović, Alan Lukežič and Matej Kristan, University of Ljubljana, [Apache 2.0](https://github.com/jovanavidenovic/DAM4SAM/blob/aad389b85c224bd408da8923e8fcb96410cf7e30/LICENSE). The modified policy adapts memory selection and pruning for one object and EfficientTAM feature shapes. It requires no additional SAM checkpoint.
- The macOS native archive includes a Cutback adapter to the system Core ML framework and [OpenCV 4.12.0](https://github.com/opencv/opencv/tree/4.12.0) built with core, imgproc and Python bindings. The archive includes the OpenCV and zlib licenses. `notices/OpenCV-NOTICES.txt` also retains the original copyright and license blocks from the selected modules, including Carotene, SoftFloat, fdlibm and the BSD sorting routines. The build excludes videoio and FFmpeg. The Windows installer selects the Python and native module files from [opencv-python-headless](https://pypi.org/project/opencv-python-headless/4.11.0.86/) and excludes its videoio FFmpeg DLL.
- The installer downloads [standalone CPython for macOS](https://github.com/astral-sh/python-build-standalone) or [embedded CPython for Windows](https://www.python.org/downloads/windows/), [NumPy](https://numpy.org/doc/stable/license.html), [Pillow](https://pillow.readthedocs.io/en/stable/about.html#license) and, for ONNX inference, [ONNX Runtime](https://github.com/microsoft/onnxruntime) or its Windows DirectML wheel directly from upstream distribution services. It retains the Python license and the selected packages’ notices. Preserve the upstream licenses and review the terms of bundled third-party libraries before mirroring these dependencies.
- The Windows wheel includes Microsoft's DirectML 1.15.4, subject to the [DirectML software license](https://www.nuget.org/packages/Microsoft.AI.DirectML/1.15.4/License). It is used by the Windows app. Keep the Microsoft notices with that package. Do not publish the DLL as a standalone asset.
- PyTorch and coremltools are build tools only. Neither is required on user machines. The worker invokes the host FFmpeg as a separate process. No video decoder executable is included in the model archives.
