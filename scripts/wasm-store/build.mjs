// Build the vendored fx-tiles for wasm32-unknown-unknown and put the module
// next to the worker that loads it.
//
//   node scripts/wasm-store/build.mjs
//
// No wasm-bindgen: the crate exports plain `extern "C"` functions and imports a
// four-function `fxio` module that glue.ts provides. CARGO_TARGET_DIR is
// respected, so on this machine set it to a drive with room (C: is tight):
//
//   $env:CARGO_TARGET_DIR='E:\cargo-targets\lossy-wasm'; node scripts/wasm-store/build.mjs
import { execFileSync } from 'node:child_process';
import { copyFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const crate = resolve(here, '../../native/fx-tiles');
const target = process.env.CARGO_TARGET_DIR ?? join(crate, 'target');
const out = join(target, 'wasm32-unknown-unknown', 'release', 'fx_tiles.wasm');
// One copy, next to the glue that loads it, so the bench worker and the app's
// worker cannot drift apart.
const dest = join(here, '../../src/core/tiles/fx/fx_tiles.wasm');

execFileSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown', '--features', 'wasm-store'], {
  cwd: crate,
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: target },
});
copyFileSync(out, dest);
console.log(`fx_tiles.wasm: ${(statSync(dest).size / 1024).toFixed(0)} KiB -> ${dest}`);
