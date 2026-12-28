// Rebuild the Engine 2 shared 64-bit WebAssembly tile memory module.
//
//   node scripts/engine2/build-wasm-mem.mjs
//
// Uses wasm64-unknown-unknown with atomics, bulk-memory, mutable-globals,
// simd128, and imported shared memory. Cargo output defaults to E:.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const crate = resolve(here, '../../native/engine2-mem');
const destDir = resolve(here, '../../src/engine2/wasm');
mkdirSync(destDir, { recursive: true });

const targetRoot = process.env.CARGO_TARGET_DIR ?? 'E:/cargo-targets/lossy-wasm';
const targetDir = join(targetRoot, 'engine2-mem');
// 6 GiB max shared 64-bit linear memory (98,304 pages * 64 KiB).
const MAX_SHARED_BYTES = 6 * 1024 * 1024 * 1024;

execFileSync(
  'cargo',
  ['build', '--release', '--target', 'wasm64-unknown-unknown', '-Z', 'build-std=std,panic_abort'],
  {
    cwd: crate,
    stdio: 'inherit',
    env: {
      ...process.env,
      CARGO_TARGET_DIR: targetDir,
      RUSTFLAGS: [
        '-C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128',
        '-C link-arg=--shared-memory',
        '-C link-arg=--import-memory',
        `-C link-arg=--max-memory=${MAX_SHARED_BYTES}`,
      ].join(' '),
    },
  },
);

const built = join(targetDir, 'wasm64-unknown-unknown', 'release', 'engine2_mem.wasm');
const dest = join(destDir, 'engine2_mem_64.wasm');
copyFileSync(built, dest);
console.log(`engine2_mem_64.wasm: ${(statSync(dest).size / 1024).toFixed(1)} KiB -> ${dest}`);
