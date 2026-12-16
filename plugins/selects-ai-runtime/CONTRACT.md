# Runtime contract v1 (PoC)

The files in `schemas/` describe the internal worker wire format, independently of the public `run_script` SDK. `plugin.json` points to `runtime.json`; Selects runtime host 2.0.560 or newer validates that registered descriptor, snapshots the listed Skills files and invokes its preparation and worker entrypoints. The root `panel.tsx` is installed separately in the Panels root and is excluded from worker snapshots; it cannot be the descriptor, preparation entrypoint or worker entrypoint. Other listed files remain required and confined to the installed package.

The preparation entrypoint receives `--output <config-json> --cache <host-owned-cache> --task <task> --ffmpeg <tool> --ffprobe <tool>`. It emits JSONL `progress` events with a step and optional completed/total counts, or `error` with a diagnostic message. Successful exit plus a bounded config JSON is required. The config contains private absolute dependency, model and tool paths; it is not exposed to the public SDK. It also names `timelines/` in the cache: a video job saves the source's frame timeline there, keyed by the file's path, size, modification time and ffprobe binary, and a later job on the same unchanged file reuses it instead of another full `ffprobe -show_frames` pass. A missing or malformed entry means a fresh probe; the folder holds at most 64 entries. `metrics.timelineCached` reports a reuse. The host copies it per job before applying provider options. IPC `stop`, SIGTERM and parent disconnect abort preparation. A partially downloaded archive or model is never published as a ready asset.

## Manual object tracks on desktop

The Object Tracker host can pass `input.follow.trackingMode` to `regions.follow`.
The UI defaults to `accurate` (EfficientTAM Ti-512 with DAM). Explicit `fast`
and requests without a mode use NanoTrack V2. This preserves face corrections
and older callers. The host pins one runtime commit for both modes. The
separate web implementation ignores this desktop hint.

`regions.precise` is a preparation-only task. It takes no media and installs
the preferred local engine and weights in the host-owned cache. If the cache
is cold when an accurate request arrives, the worker prepares it before
tracking. An accelerated pass that fails validation or inference restarts
from the seed on ONNX CPU. Cancellation and decoding failures do not trigger
a retry. A failed CPU pass fails the job.

`result.json` includes `diagnostics.regionTracker` with the engine and
verification status. For accurate matches, `diagnostics.efficientTAM` records
the provider and timings for each completed pass. The existing `follow.json`
motion format, including gaps and the anchor box, is unchanged.

## Requests

Both tasks use `contractVersion: 1`, a task name and `input.source.path` (host-resolved absolute file path). `input.sourceRange` is a nonempty half-open interval `[startSeconds, endSeconds)` in source playback seconds, with the first displayed video frame defined as zero. No timeline-placement seconds or synthetic constant-frame-rate timestamps are used.

`input.source.kind` may be `video` or `image`; omission retains the existing
video contract and result shape. The host derives this value from the Project
Resource, not the filename. An image request has no `sourceRange` or
`sampleEverySeconds`, and cannot request `foreground-video`. Initial image
support is limited to static JPEG, PNG and WebP; animated PNG/WebP,
multi-picture JPEG, GIF and HEIC are rejected explicitly. Files are limited
to 64 MiB and 32 megapixels. The decoder validates the byte container, applies
EXIF orientation including mirrored cases, and produces exactly one display
RGB raster with FFmpeg autorotation disabled. Color conversion remains the
installed FFmpeg default; ICC/HDR normalization is not implemented. Each
independent photo is its own job with fresh RVM recurrent state. RVM models
people; this extension does not add arbitrary foreground/object segmentation.

Image primary JSON results carry `sourceKind: "image"`, one `frames` or
`samples` entry at index 0 and `sourceTimeSeconds: 0`, and no `sourceRange`,
`sourceFrameRate`, `fps` or `foregroundVideo`. Zero identifies the only raster,
not a fabricated playback rate. Image face parameters contain only the
confidence threshold, with no video sampling parameters. Image matte output
is one ordinary grayscale PNG or AVIF. Inference, GPU selection, file
confinement, output validation and cancellation use the existing task paths.

Editor consumers explicitly prepare an image result with
`selects.ai.prepareMatte(result.files.manifest, projectId, { sourceKind: "image" })`.
It returns one durable `maskUrl` under the same verification and retry policy.
The existing two-argument form retains its video result type and rejects image
manifests; the image form rejects video manifests. This keeps independently
installed video consumers compatible with newer hosts.

`faces.detect` accepts positive `sampleEverySeconds` (default 0.5) and `scoreThreshold` in [0,1] (default 0.8). For each sampling boundary, it chooses the first available decoded frame at or after that boundary and reports the actual source timestamp. Missing VFR intervals do not produce invented frames. An empty `faces` array is a valid observation.

`objects.detect` accepts positive `sampleEverySeconds` (default 0.2) and `scoreThreshold` in [0,1] (default 0.4), sampled as `faces.detect` samples. `scoreThreshold` is the score at which a box may begin a track; a weaker box, down to 0.15, only continues one. It runs on desktop with `provider: "cpu"` and is not part of the web runtime.

`person.matte` accepts `downsampleRatio` in (0,1] (default 0.25). It processes every displayed frame in order. Recurrent state starts with zeros at the requested interval start and remains private to the job. No spatial resize is applied to the source raster; the model's internal downsample ratio controls its inference work.

`input.alphaEncoding` accepts `grayscale-png-8bit` or `grayscale-avif-8bit`.
Omitting it preserves PNG for existing requests and recovered jobs. A consumer
can explicitly request AVIF through SDK `options.alphaEncoding` when the host
supports that format. AVIF masks remain individual files; no archive, mask video
decoder or extraction step is involved.

`outputMode` defaults to `alpha-frames`. Explicit `foreground-video` adds an alpha-preserving ProRes 4444 MOV encoded from the model's `fgr` and `pha` outputs in the same inference. It requires verified constant-rate source PTS (with source-time-base rounding tolerance); VFR is rejected before inference for this mode. The interval may start between frames: `foregroundVideo.sourceStartSeconds` names the actual first selected source frame, and `durationSeconds` is the selected frame count divided by the verified rational rate. Consumers must use these values for the original Main source range.

This prototype accepts square sample aspect ratio (`1:1`) and reports missing SAR as `unspecified-assumed-square`; explicit non-square SAR is rejected. Rotation is applied by FFmpeg before pixel coordinates are assigned. The installed decoder's default RGB24 color conversion is recorded, but not normalized across different FFmpeg builds. Equivalent source bytes therefore do not imply identical RGB tensors on both platforms.

## Progress and completion

The registered worker uses one JSON object per line on the dedicated host event pipe (fd 4, `--event-output-fd 4`); standalone direct CLI execution defaults to stdout. The host descriptor declares `fd4-jsonl`, and the verification job host supplies that pipe. Native diagnostics may write stdout or stderr; neither is interpreted as progress on this transport. Legacy descriptors keep stdout JSONL. Event types are: `accepted`, `progress`, `result` or `error`. Stderr is reserved for diagnostics. Progress reports a step, optional completed/total counts and internal process identifiers; these identifiers do not belong in a future public SDK schema.

The supervisor creates a workflow ID and `status.json` with queued/running/canceling/succeeded/failed/canceled/interrupted states. `result.json` is persisted only after result validation and source identity rechecking. An emitted result alone is insufficient: the host also waits for successful worker exit. A cancellation request before the host's terminal commit takes precedence; IPC asks the worker to abort, a delayed tree-kill covers stuck inference, and the host suppresses any late result and removes its success payload after worker exit. A finished terminal job ignores further cancellation. Canceled or failed folders must not be adopted as completed results. Source size/mtime is rechecked, not a cryptographic lock against concurrent file replacement. Atomic JSON replacement does not guarantee power-loss durability.

## File results

All reported files are slash-separated relative paths confined by realpath to the job's output folder. Absolute paths, traversal and escaping symlinks are rejected. The Selects file adapter replaces these internal paths with managed file handles after adoption.

YuNet's `faces.json` uses display pixels after rotation, `xyxy` box objects (`xmin`, `ymin`, `xmax`, `ymax`), five landmarks in right-eye/left-eye/nose/right-mouth/left-mouth order and scores in [0,1]. Boxes are clamped to the display raster; landmarks preserve model coordinates. Sample indices refer to decoded interval frames, not ordinal sample numbers. Input uses bilinear downscaling without upscaling, top-left placement on a black 640x640 tensor, BGR NCHW floats in [0,255]. This is a specific preprocessing contract and is not equivalent to every existing dynamic-input YuNet pipeline.

RVM's `matte.json` lists every interval frame with index, actual source timestamp
and a relative image file matching `alphaEncoding`. Alpha is continuous
grayscale 8-bit (0 transparent, 255 opaque), not a binary threshold mask. PNG
uses the standard lossless Paeth filter and zlib level 6. AVIF uses libaom CRF 24,
full-range 8-bit monochrome, still-picture mode and one keyframe per image.
Mac uses explicit all-intra search, CPU speed 7 and four threads with row-based
parallelism; Windows retains CPU speed 6 and two threads pending platform validation. AVIF is lossy: soft edges can change, and size depends on
the mask content and encoder build. Both keep the full raster and every frame.

The AVIF writer streams the RVM gray buffer into one configured FFmpeg process
with backpressure. FFmpeg image2 writes independent still AVIF containers;
explicit global headers provide each image's AV1 configuration. A synthetic
one-frame-per-second encoder clock only controls image output ordering; source
PTS remains authoritative in `matte.json`. There are no intermediate PNG or
raw files on disk and no new Python, Node installation or codec dependency in
Selects. Encoder process failure or cancellation cannot publish a successful
manifest. Job-private `.partial.avif` files are checked after successful exit
and renamed before publishing the manifest. Dimensions, timestamps, frame
count, file confinement and PNG/linked primary AVIF headers are checked before
completion; independent FFmpeg decoding provides additional pixel verification.

For `foreground-video`, `files.foreground` names `foreground.mov`; `matte.json.foregroundVideo` records its encoding, rational frame rate, dimensions, frame count, source start and duration. The encoder verifies codec/profile, alpha pixel format, clock and decoded frame count before atomically publishing the final filename. Main registers it as an opaque media artifact. An explicit `project.importArtifact(result.files.foreground)` copies it into Library-owned media and returns a stable Resource ID; retries reuse the same import. ProRes is a large intermediate format, not a compact final storage choice.

The Lab requests `alpha-frames` and calls
`selects.ai.prepareMatte(result.files.manifest, projectId)` with explicit commit
authorization. Main verifies successful job ownership and integrity, adopts the
individual PNG or AVIF images into the host's durable plugin-data image storage, and returns the
original Resource ID, exact source range, raster size, encoding and timestamped
local URLs. Relative image strings read from JSON are not standalone public
import capabilities. The full URL sequence stays inside the edit script rather
than crossing the Panel's inline result limit. The script keeps the original
Main audio, adds a background and an original-video overlay, and attaches a
luminance mask Effect to that overlay. The Effect selects the last cached source
timestamp at or before its source-relative clock; an out-of-range clock produces
no pixels. Original RGB masked by alpha can differ at soft boundaries from RVM's
separately corrected `fgr` output. New masks require verified hashes and
authoritative source timing; saved Draft recovery remains independent of job
retention.

### `objects.json`

YOLOX nano reports the 80 COCO classes, people included, in display pixels after rotation with `xyxy` box objects clamped to the display raster. `samples[].objects[]` are `{trackId, class, score, box}`; `tracks[]` are `{trackId, class, start, end, t, box, envelope, firstBox, lastBox, sampleCount, score}`, where `box` is the track's box at `t`, near its middle, and `envelope` covers every box of the track. `trackingScope` is `request`: boxes of one class are linked from sample to sample by overlap (at least 0.3, across a gap of at most one second), and a track seen on fewer than three samples is dropped with its boxes, so a sample lists only objects that belong to a track. A photo keeps every box as a one-sample track. Track numbers mean nothing outside the request. The class is the detector's guess and one thing can be split over several tracks or named differently from track to track; consumers judge that. Input uses bilinear scaling to fit 416x416, top-left placement on a tensor padded with 114, BGR NCHW floats in [0,255].

## Provider and version policy

Once `prepareMatte` has atomically published and verified its durable bundle,
the host releases only registered, hash-matching private frame copies. The
primary manifest and foreground artifacts remain available. Relative frame
paths in `readJSON` describe inference output; they are not public file-read
capabilities or a retention guarantee after adoption. Consumers render the
durable URLs returned by `prepareMatte`. Retry and restart reuse the same
receipt and URLs even after scratch release. A failed preparation does not
release scratch, and best-effort cleanup failure does not fail adoption.
This policy does not delete referenced durable masks or implement general GC.

The config pins ONNX Runtime 1.30.0 and model SHA-256. Public matte `options.provider` accepts `auto`, `cpu` and Windows-only `dml`. Newly accepted Main jobs normalize omission to `auto`; pre-auto CPU journals preserve their stored options and idempotent retry. YuNet remains CPU-only and rejects `auto`/`dml`.

Auto probes Windows DirectML using the original pinned FP32 ONNX model. Prepared Mac ARM64 runtimes probe WebGPU through Dawn/Metal and ORT Web 1.30.0 in a plugin-owned Node 24.18.0 worker. WebGPU derives equivalent channel zero-padding on five Conv inputs from hash-verified original bytes and records the derived SHA, transform version and required `basic` graph optimization separately. RGB24-to-planar conversion and recurrent state remain on GPU; only the requested alpha/foreground outputs are downloaded. A GPU finite-value reduction verifies the first outputs without downloading recurrent state. A hardware Apple adapter and GPU-resident output tensors are required; individual ORT kernel placement is not profiled.

CoreML remains a private runtime-config experiment with `enableCoreMlAuto: true`, using MLProgram, CPUAndGPU and subgraphs (`coreMlFlags: 0x32`). DirectML/CoreML require accelerated kernel events in a bounded first-frame ORT profile. Every path runs the first actual source frame with zero recurrent state and validates its output. The successful first result and session continue the job without running that frame twice. Initial auto compatibility failures release the probe and start CPU from zero on the same RGB frame. Optional WebGPU dependency preparation failure preserves CPU availability and its diagnostic reason. Cancellation prevents fallback. Explicit DirectML does not fall back, and a later inference error or worker crash never switches providers. Failed and canceled jobs expose no successful artifact.

Diagnostics report requested/selected provider, selection reason, rejected attempts and the observation scope. DirectML/CoreML report observed kernel placement; WebGPU reports the hardware adapter, GPU state retention and derived model metadata, with `observedExecutionProviders: null` and no claim of GPU-only kernel placement. CoreML kernel events do not prove all operations ran on GPU: its compute units permit CPU, and RVM retains CPU partitions. A Windows device ID is not a verified physical GPU name. WebGPU inference metrics wait for GPU submission completion; alpha/foreground downloads are timed separately as `readbackMilliseconds`. GPU preprocessing measures CPU upload/shader submission time; queued conversion work completes within the inference wait. GPU-first is an availability policy, not a total-time guarantee; short jobs can be slower because of initialization and encoding.

The protocol version, task contract and model/preprocessing version are distinct. Changing the model or preprocessing can change numerical results even when the request schema remains unchanged. The prototype does not implement server adapters, retries or exactly-once submission; a server adapter must preserve task contracts while implementing its own transport, cancellation and file materialization.

## Experimental active-speaker observations

`speakers.detect` is video-only and requires an explicit positive interval no
longer than 60 seconds. Only CPU execution is supported. Face `scoreThreshold`
controls YuNet detections; it is not a speaking threshold. Sampling overrides
are rejected because Light-ASD requires consecutive 25 fps crops and aligned
16 kHz audio. The task decodes bounded windows rather than scanning the full
source PTS timeline, and reads no frame timestamps beyond the source origin.

Every decoded frame is compared with its predecessor using a 64 × 36 RGB
thumbnail with four samples per cell. Mean normalized RGB difference above
0.04 and a changed-pixel fraction above 0.12 (pixel difference above 0.1)
request every-frame detection for the whole window. This is a conservative
appearance-change signal, not a semantic scene-cut classifier: broad motion
or flashes may also trigger it; small local changes may not.

Otherwise YuNet runs on every 8th decoded frame and the window's last frame.
`faceDetectionStride: 8` describes the maximum stride, and
`faceDetectionPolicy: "frame-change-dense-window"` identifies this policy.
Metrics include `denseWindows`, `sparseWindows`, `changeMilliseconds`,
`faceDetections`, and separate decode/face/ASD times. `changeWindows` diagnostics
record triggered source windows and local change-frame indices.

Sparse tracks join adjacent scheduled detections; dense tracks retain the
existing five-frame gap tolerance. A track is
kept when its detections stand for 70% of the window's frames. Between two
detections of a track, every frame carries a face with linearly interpolated
box and detector score, marked `interpolated: true` and without landmarks.
Light-ASD scores every frame of a track from crops along that path, so
interpolated faces carry `activeSpeakerScore` like detected ones. Nothing is
extrapolated before a track's first or after its last detection. Faces that
join no track appear only on detection frames.

The primary output is `speakers.json` through `files.detections`. A sample
contains source timestamps, source-pixel face boxes and optional
`activeSpeakerScore` plus a window-local `trackId`. Scores are finite raw
logits (`scoreKind: "uncalibrated-logit"`), not probabilities. A missing score
is unknown, not silent. Track IDs are not global identities and cannot connect
people across windows or cameras. Input audio comes from the same video.
Clients must check the host's `activeSpeakerSupported` before submission.

## Optional preparation reuse sidecar

CPU face/speaker preparation writes `preparation-reuse.json` next to the requested output config. Version 1 contains absolute `paths` covering the complete native environment (including common modules and its ready marker), pinned model files and resolved media tools. A supporting host may reuse successful JSON configuration only while these dependencies, runtime source, task and child environment remain unchanged. Worker model pins and fresh session creation remain required. Runtimes with transient hardware/permission decisions omit this sidecar; shared matte preparation always does. Missing, invalid or unsupported sidecars mean ordinary per-job preparation. Old hosts ignore the file.

## Web runtime (faces.detect, speakers.detect, person.matte)

`plugin.json` names `webRuntime: "web/runtime.mjs"`, a single self-contained ES module that Selects' web host imports in a dedicated Worker. Web hosts admit this package, and plugins that require it, only because of that declaration; a runtime without `webRuntime` stays desktop-only. The module exports `contractVersion: 1`, `tasks: ["faces.detect", "speakers.detect", "person.matte"]`, its pinned `assets` and `run(context)`.

The host passes the desktop `request.json` shape without a file path, plus:

- `source` for `faces.detect`: `width`/`height` in displayed pixels (track rotation and EXIF orientation applied), `frameTimes` (ascending source seconds inside `sourceRange`, the first displayed frame being zero; `[0]` for a photo), and `frames(indices)`, an async iterable of packed RGB24 frames for those indices in order.
- `source` for `speakers.detect`: `width`/`height` and `decodeWindow({ startSeconds, durationSeconds, fps, width, height, audioSampleRate })`, which resolves `{ rgb, pcm }`: the frames and mono signed 16-bit audio that desktop's two FFmpeg commands write for that window.
- `source` for `person.matte`: `width`/`height`, `frameTimes` as for faces, and `canvases(indices)`, an async iterable of `{ index, sourceTimeSeconds, canvas }` in order, where `canvas` is an `OffscreenCanvas` or `ImageBitmap` of the displayed frame at `width` x `height`. For video it may add `timeline: { timeBase: { numerator, denominator }, pts, averageFrameRate: "N/D", firstIndex }`: the integer ticks of every displayed frame relative to the first and the `pts` index of `frameTimes[0]`. When these ticks verify a constant frame rate (`lib/constant-frame-rate.cjs`), the manifest records `sourceFrameRate` and the complete frame-index `sourceRange` exactly as desktop does; without `timeline` it records neither.
- `writeOutput(relativePath, bytes)` (`person.matte`): stores one job output file, `alpha/NNNNNN.png`.
- `download({ url, size, sha256 })`: verified network bytes. The host accepts only `https` pins and rejects any size or digest mismatch.
- `readPackageFile({ path, size, sha256 })`: a verified file listed in this package, such as the bundled Light-ASD model. The web host stores only `web/runtime.mjs` and the Panel when it installs this package, and reads other listed files from the installed library commit on demand.
- `importModule(bytes)`, `emitProgress(event)` and `signal`.

`run` returns `{ files: { detections: { name, mediaType, json } }, metrics, diagnostics }` with `faces.json` or `speakers.json` in the desktop schema, or `{ files: { manifest: { name: "matte.json", mediaType, json } }, metrics, diagnostics }` for `person.matte`. The host validates and stores the document, then serves it through the same `selects.ai` result and `readJSON` calls as on desktop. `diagnostics.backend` is `onnxruntime-web-wasm` for faces and speakers and `onnxruntime-web-webgpu` for matte.

On web, `faces.detect` and `speakers.detect` accept `provider: "cpu"` (the default) and `"auto"`; desktop accepts `cpu` only. `auto` runs YuNet and Light-ASD on ONNX Runtime's WebGPU build (`executionProviders: ["webgpu", "wasm"]`; ONNX Runtime keeps shape operators on WebAssembly) when the browser offers a hardware adapter, as matte requires, and the WebAssembly build otherwise. That vetted adapter is handed to ONNX Runtime (`env.webgpu.adapter`), so it does not request another one. The choice is made before the first frame and never changes during a job; there is no fallback after a WebGPU session error. Diagnostics report the selected `provider` (`webgpu` or `cpu`), `requestedProvider`, the matching `backend` and, for WebGPU, `webgpu.adapter`. On an Apple GPU the WebGPU documents had the WebAssembly samples, faces and tracks, with boxes within 0.0002 px and speaker scores within 2.3e-6 (VALIDATION.md); other GPUs are unmeasured. On that Mac 12 WebAssembly threads were faster than WebGPU, so a cross-origin isolated host should keep `cpu`.

`person.matte` on web runs the desktop WebGPU path in the browser: the same derived RVM model (`lib/rvm-conv-padding.cjs` writes the bytes of the desktop protobufjs transform without a protobuf library), session options and GPU first-frame validation (`lib/webgpu-rvm-session.cjs`), fresh recurrent state per job and one fresh-state inference for an image. Each canvas is copied to an `rgba8unorm` texture with `copyExternalImageToTexture` and a compute shader writes the planar float RGB input, so source pixels are not read back. It accepts `provider: "auto"` (the default), `alphaEncoding: "grayscale-png-8bit"` and alpha frames only; other providers, AVIF and `foreground-video` are refused. Before any frame it requires `navigator.gpu` and a hardware adapter (no fallback or software adapter, any vendor); there is no CPU or WASM fallback during a job. `matte.json` has the desktop schema; its diagnostics report `selectedProvider: "webgpu"`, the adapter, the derived model metadata and `preprocessing: "canvas-copy-external-image-rgba8-to-planar-f32"`. PNG masks have the desktop Paeth-filtered scanlines, compressed with `CompressionStream("deflate")`.

Speaker scoring is `lib/speaker-window.cjs`, shared with `tasks/speakers-detect.cjs`: the same windows, analysis size, change detection, YuNet stride, tracking, MFCC and Light-ASD passes. On identical decoded input the web task writes the desktop document (boxes within 0.0002 px, scores within 1e-6). The web host decodes with WebCodecs only and fails a source it cannot decode with `AI_SOURCE_UNSUPPORTED` before `run` is called, so this module never sees an undecodable file. Browser and FFmpeg decoding differ slightly in pixels, so results from the same file are close to, not identical with, desktop.

ONNX Runtime Web 1.30.0 is pinned to the single-file WebAssembly build (`ort.wasm.bundle.min.mjs` and `ort-wasm-simd-threaded.wasm`, matching the npm tarball); matte uses its WebGPU build (`ort.webgpu.bundle.min.mjs` and `ort-wasm-simd-threaded.asyncify.wasm`). The original RVM model is downloaded from Cutback's CDN copy of the GitHub release file (same size and SHA-256), because the release URL sends no CORS headers. The verified binary is passed to ONNX Runtime directly. Faces and speakers run on ONNX Runtime's WebAssembly thread pool when the page is cross-origin isolated (`crossOriginIsolated` and `SharedArrayBuffer`, from COOP/COEP or `Document-Isolation-Policy`): half of `navigator.hardwareConcurrency` up to 8 cores and all but four above that, at most 12, reported as `diagnostics.wasmThreads`; the page keeps cores for its own work while a job runs. Without isolation a browser offers no shared memory and they run on one thread. ONNX Runtime starts each thread's Worker from its module's own URL, so the threaded module is imported from a blob URL the runtime keeps for the life of the job's Worker instead of through `importModule`, whose URL the host revokes after the import. Thread count changes only floating-point summation order: detections, boxes and tracks are identical and speaker scores differ by under 1e-6. `person.matte` stays single-threaded on WebGPU.

`web/runtime.mjs` is generated. Edit `web/runtime.source.mjs` or the shared libraries it imports, then run `node scripts/build-web-runtime.cjs`. The build embeds every reachable `lib/*.cjs` verbatim in a small module table and refuses any library that loads something other than a sibling `./*.cjs`, so desktop and web share one implementation. `tests/web-runtime.test.cjs` fails when the generated file is stale. With `YUNET_MODEL` set, it also checks that the web and desktop face tasks write identical detections; with `RVM_MODEL` set, it runs `person.matte` against a stand-in WebGPU device on the real derived model. `tests/rvm-conv-padding.test.cjs` checks the derived model SHA-256 against desktop's when `RVM_MODEL` is set.

## Desktop analysis latency measurements

Face and speaker result `metrics.stageTimings` contain exclusive cumulative
`{ calls, milliseconds }` stages, `totalMilliseconds`, and `otherMilliseconds`.
They separate model loading/release, RGB/PCM or tensor preparation, YuNet
`faceInference`, Light-ASD `speakerInference`, postprocessing, and file writing.
Only awaited model `session.run()` calls count as inference. Existing timing
fields retain their previous (sometimes broader) meanings.

For speakers, `mediaDecode` measures the combined wait for concurrent video and
audio FFmpeg tools per window. `videoDecodeMs` and `audioDecodeMs` are overlapping
tool wall times: do not add them together or to `mediaDecode`. For faces,
`mediaDecodeWait` measures iterator advancement including RGB assembly; decoding
can also progress while inference runs, so it is exposed decode wait, not full
FFmpeg CPU time. `decoderWaitMs` measures the narrower stdout wait.

`runtimeTimings` separates source probing, native module loading, model checksum,
tool version checks, the entire task, and output validation. Its `task` includes
all `stageTimings`; those two summaries must not be added together. `probeMetrics`
records successful metadata cache hits, FFprobe calls and cumulative tool wall
time. A fresh analysis request can still reuse metadata and installed models.
No source paths, pixels, audio, transcripts or model outputs are added to these
measurements. This instrumentation does not change sampling or inference settings.

For `faces.analyze`, `analysis.json` references face card thumbnails through
`appearances[].portraitId` when a crop is available. The corresponding job-local
file is `portraits/<sha256>.png` (desktop) or `portraits/<sha256>.jpg` (web).
Identical crops share a file. The hex digest covers the original encoded bytes.
