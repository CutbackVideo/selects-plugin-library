#!/usr/bin/env bash
# Activate emsdk 4.0.5, then run from any directory. Sources and objects are cached locally.
set -euo pipefail
cd "$(dirname "$0")/.."
em++ --version | head -1 | grep -q '4\.0\.5' || { echo 'emsdk 4.0.5 required' >&2; exit 1; }
work="$PWD/.tmp/csrt-wasm"
mkdir -p "$work"
fetch() {
  if [[ ! -d "$work/$1" ]]; then
    git clone --quiet --depth 1 --branch 4.12.0 "https://github.com/opencv/$1.git" "$work/$1"
  fi
  [[ "$(git -C "$work/$1" rev-parse HEAD)" == "$2" ]]
}
fetch opencv 49486f61fb25722cbcf586b7f4320921d46fb38e
fetch opencv_contrib d943e1d61c8bc556a13783e1546ee7c1a9e0b1cf
build="$work/build"
emcmake cmake -S "$work/opencv" -B "$build" -G Ninja \
  -DOPENCV_EXTRA_MODULES_PATH="$work/opencv_contrib/modules" -DBUILD_LIST=tracking \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_FLAGS="-msimd128 -fexceptions" -DCMAKE_C_FLAGS=-msimd128 \
  -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTS=OFF -DBUILD_PERF_TESTS=OFF -DBUILD_EXAMPLES=OFF \
  -DBUILD_opencv_apps=OFF -DBUILD_opencv_js=OFF -DWITH_PTHREADS_PF=OFF -DWITH_IPP=OFF \
  -DWITH_OPENCL=OFF -DWITH_ITT=OFF -DWITH_ADE=OFF -DCPU_BASELINE= -DCPU_DISPATCH= \
  -DOPENCV_DISABLE_FILESYSTEM_SUPPORT=ON
cmake --build "$build" --target opencv_tracking
out=web
em++ -O3 -msimd128 -fexceptions -I"$build" \
  -I"$work/opencv/modules/core/include" -I"$work/opencv/modules/video/include" \
  -I"$work/opencv/modules/imgproc/include" -I"$work/opencv_contrib/modules/tracking/include" \
  native/csrt.cpp "$build"/lib/libopencv_{tracking,video,imgproc,core}.a \
  -sFILESYSTEM=0 -sENVIRONMENT=worker -sALLOW_MEMORY_GROWTH -sMODULARIZE -sEXPORT_ES6 \
  -sEXPORTED_FUNCTIONS=_prepare,_initialize,_update -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32 \
  -o "$out/csrt.mjs"
# The virtual runtime has no home directory.
sed 's|HOME:"/home/[a-z_]*"|HOME:"/"|;s/[[:space:]]*$//' "$out/csrt.mjs" > "$work/csrt.mjs"
mv "$work/csrt.mjs" "$out/csrt.mjs"
chmod 644 "$out/csrt.wasm"
cp "$work/opencv/LICENSE" licenses/OpenCV-LICENSE.txt
