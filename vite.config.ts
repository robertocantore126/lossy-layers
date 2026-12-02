import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Experimental isolation is opt-in per server process. The normal dev server
// and the single-file Artifact output retain their existing response policy.
const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
// The desktop window is isolated by headers too: Tauri serves this dev server in
// development and the bundled assets in a build, and both send the headers, so
// neither needs the service-worker shim. The browser keeps its own opt-in.
const isolated = env.LOSSY_COI === '1' || Boolean(env.TAURI_ENV_PLATFORM);
const isolationHeaders: Record<string, string> = isolated ? {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
} : {};

// Everything is inlined into one HTML file: that is what the Artifact host
// serves, and it also means the built page runs straight off the filesystem.
export default defineConfig({
  // GitHub Pages serves the repo under /lossy-layers/; everything else uses '/'.
  // viteSingleFile forces base './', which inline (blob:) workers cannot
  // resolve, so the site path also travels as an absolute constant.
  base: env.LOSSY_BASE ?? '/',
  define: { __LOSSY_BASE__: JSON.stringify(env.LOSSY_BASE ?? '/') },
  plugins: [viteSingleFile()],
  optimizeDeps: { noDiscovery: true, include: ['@jsquash/jpeg/encode', '@jsquash/jpeg/decode', '@jsquash/webp/encode', '@jsquash/webp/decode', 'wasm-feature-detect'] },
  server: { headers: isolationHeaders, watch: { ignored: ['**/.perf-build/**', '**/.freebuff/**', '**/dist/**'] } },
  preview: { headers: isolationHeaders },
  // The segmenter runs in a module worker, and a single-file build has nowhere
  // to emit a separate worker chunk. `?worker&inline` turns it into a blob URL
  // built at runtime, which needs the ES format to stay a module there.
  worker: { format: 'es', rollupOptions: { output: { codeSplitting: false } } },
  build: {
    target: 'es2022',
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
    chunkSizeWarningLimit: 4000,
  },
});

