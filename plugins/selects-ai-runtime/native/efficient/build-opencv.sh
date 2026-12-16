#!/bin/sh
# Build the Python image primitives. The desktop host owns video decoding.
set -eu
archive=$1
python=$2
packages=$3
test "$(shasum -a 256 "$archive" | cut -d' ' -f1)" = 8b738389cede219405f6f3880b851efa3415ccd674752219377353f017d2994d
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
tar -xzf "$archive" -C "$dir" opencv-python-4.12.0.88/opencv
src="$dir/opencv-python-4.12.0.88/opencv"
build="$dir/build"
cmake -S "$src" -B "$build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0 "-DCMAKE_CXX_FLAGS=-ffile-prefix-map=$dir=opencv" \
    "-DCMAKE_C_FLAGS=-ffile-prefix-map=$dir=opencv" \
    -DBUILD_LIST=core,imgproc,python3 -DBUILD_SHARED_LIBS=OFF \
    -DWITH_FFMPEG=OFF -DBUILD_opencv_videoio=OFF -DWITH_AVFOUNDATION=OFF \
    -DWITH_OPENCL=OFF -DWITH_IPP=OFF -DWITH_ITT=OFF -DWITH_EIGEN=OFF \
    -DWITH_LAPACK=OFF -DWITH_PROTOBUF=OFF -DWITH_ADE=OFF \
    -DBUILD_TESTS=OFF -DBUILD_PERF_TESTS=OFF -DBUILD_EXAMPLES=OFF \
    -DBUILD_opencv_apps=OFF -DBUILD_JAVA=OFF -DOPENCV_SKIP_PYTHON_LOADER=ON \
    -DBUILD_opencv_python3=ON "-DPYTHON3_EXECUTABLE=$python/bin/python3.12" \
    "-DPYTHON3_INCLUDE_DIR=$python/include/python3.12" "-DPYTHON3_LIBRARY=$python/lib/libpython3.12.dylib" \
    "-DPYTHON3_NUMPY_INCLUDE_DIRS=$packages/numpy/_core/include" "-DPYTHON3_PACKAGES_PATH=$packages"
# Remove build-machine paths from the generated information string.
"$python/bin/python3.12" -IB - "$build" "$python" "$dir" <<'PY'
from pathlib import Path
import sys
build, python, work = sys.argv[1:]
info = Path(build) / 'modules/core/version_string.inc'
text = info.read_text().replace(python, '<python>').replace(work, '<opencv>')
text = '\n'.join(line if 'CMake build tool:' not in line else '"    CMake build tool: Ninja\\n"' for line in text.splitlines())
info.write_text(text + '\n')
PY
cmake --build "$build" --target opencv_python3 --parallel 2
cp "$build"/lib/*/cv2*.so .
cp "$src/LICENSE" OpenCV-LICENSE.txt
cp "$src/3rdparty/zlib/LICENSE" zlib-LICENSE.txt
"$python/bin/python3.12" -IB - "$src" <<'PY'
"""Collect license blocks from the pinned OpenCV source, including nested credits."""
from pathlib import Path
import re
import sys

src = Path(sys.argv[1])
sections = [(src / name).read_text() for name in ("COPYRIGHT", "doc/LICENSE_CHANGE_NOTICE.txt")]
roots = (
    "modules/core/include",
    "modules/core/src",
    "modules/imgproc/include",
    "modules/imgproc/src",
    "modules/python/src2",
    "modules/python/bindings",
    "hal/carotene",
)
# Additional terms can occur far below the file header, e.g. BSD qsort in datastructs.cpp.
comments = re.compile(r"/\*.*?\*/|//[^\n]*(?:\n[ \t]*//[^\n]*)*", re.S)
terms = re.compile(r"copyright|redistribution and use|permission (?:is |to )|provided 'as-is'", re.I)
blocks = set()
for root in roots:
    for file in (src / root).rglob("*"):
        if file.suffix not in (".cpp", ".hpp", ".h", ".c", ".mm", ".inl"):
            continue
        for block in comments.findall(file.read_text()):
            if terms.search(block):
                blocks.add(block.strip())
sections.extend(sorted(blocks))
Path("OpenCV-NOTICES.txt").write_text("\n\n".join(sections) + "\n")
PY
