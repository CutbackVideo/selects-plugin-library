"""Archive only the model exports, or the macOS bridge and image primitives."""

import argparse
import gzip
import hashlib
import io
from pathlib import Path
import tarfile

ROOT = Path(__file__).resolve().parents[2]
NOTICE = """EfficientTAM Ti-512, converted for Selects Object Tracker.
Upstream: https://github.com/yformer/EfficientTAM/tree/abcd061ebd3cc6e7527d152d75b890126aaa53f6
Copyright (c) Meta Platforms, Inc. and affiliates. All Rights Reserved.
EfficientTAM authors and contributors. Apache License 2.0.
Original efficienttam_ti_512x512.pt SHA-256:
7d4d652a465f0081391050932f45d8a66768ccc99c8ea393ce8a5927e83f3b9b

Modified by Cutback. The original checkpoint is split into four inference graphs
and fixed prompt/position constants. The Core ML export uses FP16 and the ONNX
export FP32. These are converted weights, not an upstream release.
The host integrates a modified policy from DAM4SAM (Videnovic, Lukezic, Kristan),
https://github.com/jovanavidenovic/DAM4SAM/tree/aad389b85c224bd408da8923e8fcb96410cf7e30
No additional SAM or DAM checkpoint is included.
"""


def contents(kind, source):
    yield "notices/Apache-2.0.txt", (ROOT / "licenses/Apache-2.0.txt").read_bytes()
    if kind == "native":
        yield (
            "notices/NOTICE.txt",
            (
                b"Selects Core ML adapter and OpenCV 4.12.0 image primitives.\n"
                b"Custom build limited to core, imgproc and Python bindings. No videoio or FFmpeg.\n"
                b"https://github.com/opencv/opencv/tree/4.12.0\n"
            ),
        )
        for f in ("OpenCV-LICENSE.txt", "zlib-LICENSE.txt", "Carotene-NOTICES.txt"):
            yield "notices/" + f, (source / f).read_bytes()
        for f in ("CoreTracking.dylib", "cv2.cpython-312-darwin.so"):
            yield "modules/" + f, (source / f).read_bytes()
    else:
        yield "notices/NOTICE.txt", NOTICE.encode()
        for name in ("no_pointer.npy", "constants.npz"):
            yield "models/" + name, (source / name).read_bytes()
        for name in ("vision", "attend", "decode", "write"):
            if kind == "onnx":
                yield "models/" + name + ".onnx", (source / (name + ".onnx")).read_bytes()
            else:
                directory = source / (name + ".mlmodelc")
                for relative in (
                    "analytics/coremldata.bin",
                    "coremldata.bin",
                    "model.mil",
                    "weights/weight.bin",
                ):
                    yield (
                        "models/" + directory.name + "/" + relative,
                        (directory / relative).read_bytes(),
                    )


def make(kind, source, output):
    with (
        output.open("wb") as dest,
        gzip.GzipFile(filename="", fileobj=dest, mode="wb", mtime=0, compresslevel=5) as gz,
    ):
        with tarfile.open(fileobj=gz, mode="w|", format=tarfile.USTAR_FORMAT) as tar:
            for name, data in contents(kind, source):
                if any(
                    marker in data
                    for marker in (b"/Users/", b"/Volumes/", b"/private/var/", b"/private/tmp/")
                ):
                    raise RuntimeError("Build path in " + name)
                entry = tarfile.TarInfo("package/" + name)
                entry.size = len(data)
                tar.addfile(entry, io.BytesIO(data))
    print(output.name, output.stat().st_size, hashlib.sha256(output.read_bytes()).hexdigest())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("kind", choices=["coreml", "onnx", "native"])
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    make(args.kind, args.source, args.output)
