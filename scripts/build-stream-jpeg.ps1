$ErrorActionPreference = 'Stop'
$workspace = Split-Path $PSScriptRoot -Parent
$sdk = Join-Path $workspace '.perf-build/emsdk'
$source = Join-Path $workspace '.perf-build/libjpeg-turbo'
$build = Join-Path $workspace '.perf-build/jpeg-wasm'
# Sources: libjpeg-turbo 3.0.4 (f29eda648547b36aa594c4116c7764a6c8a079b9).
# Built and tested with Emscripten 6.0.12.
# Install/activate Emscripten in .perf-build/emsdk before rebuilding.
$env:EMSDK = $sdk
$env:EM_CONFIG = Join-Path $sdk '.emscripten'
$env:PATH = "$(Join-Path $sdk 'upstream/emscripten');$env:PATH"
& (Join-Path $sdk 'upstream/emscripten/emcmake.exe') cmake -S $source -B $build -G Ninja -DENABLE_SHARED=OFF -DENABLE_STATIC=ON -DWITH_TURBOJPEG=OFF -DWITH_SIMD=OFF -DCMAKE_BUILD_TYPE=Release
if ($LASTEXITCODE) { throw 'CMake configure failed' }
cmake --build $build --target jpeg-static -j 8
if ($LASTEXITCODE) { throw 'libjpeg build failed' }
& (Join-Path $sdk 'upstream/emscripten/emcc.exe') "$workspace/src/pipeline/native/jpeg-stream.c" "$build/libjpeg.a" "-I$source" "-I$build" -O3 -sMODULARIZE=1 -sEXPORT_ES6=1 -sSINGLE_FILE=1 -sENVIRONMENT=worker -sALLOW_MEMORY_GROWTH=1 -sFILESYSTEM=0 '-sEXPORTED_RUNTIME_METHODS=["HEAPU8"]'  '-sEXPORTED_FUNCTIONS=["_malloc","_free","_encoder_begin","_encoder_write","_encoder_finish","_encoder_data","_encoder_size","_encoder_free","_encoder_transcode"]' -o "$workspace/src/pipeline/native/jpeg-stream.js"
if ($LASTEXITCODE) { throw 'Native stream binding failed' }

