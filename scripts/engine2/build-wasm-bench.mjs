// Rebuild both wasm32-unknown-unknown and wasm64-unknown-unknown SIMD builds
// of `native/engine2-bench` and copy them into `src/engine2/wasm/`.
//
//   node scripts/engine2/build-wasm-bench.mjs
//
// Cargo output defaults to E:/cargo-targets/lossy-wasm so C: is not filled.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const crate = resolve(here, '../../native/engine2-bench');
const destDir = resolve(here, '../../src/engine2/wasm');
mkdirSync(destDir, { recursive: true });

const targetRoot = process.env.CARGO_TARGET_DIR ?? 'E:/cargo-targets/lossy-wasm';

function buildOne(triple, outName, extraArgs) {
  const targetDir = join(targetRoot, 'engine2-bench', triple);
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: targetDir,
    RUSTFLAGS: '-C target-feature=+simd128',
  };
  console.log(`\nBuilding ${triple} (SIMD)...`);
  execFileSync(
    'cargo',
    ['build', '--release', '--target', triple, ...extraArgs],
    { cwd: crate, stdio: 'inherit', env },
  );
  const built = join(targetDir, triple, 'release', 'engine2_bench.wasm');
  const dest = join(destDir, outName);
  copyFileSync(built, dest);
  console.log(`${outName}: ${(statSync(dest).size / 1024).toFixed(1)} KiB -> ${dest}`);
}

buildOne('wasm32-unknown-unknown', 'engine2_bench_32.wasm', []);
buildOne('wasm64-unknown-unknown', 'engine2_bench_64.wasm', ['-Z', 'build-std=std,panic_abort']);
