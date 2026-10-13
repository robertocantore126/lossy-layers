import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Everything is inlined into one HTML file: that is what the Artifact host
// serves, and it also means the built page runs straight off the filesystem.
export default defineConfig({
  plugins: [viteSingleFile()],
  optimizeDeps: { noDiscovery: true, include: ['@jsquash/jpeg/encode', '@jsquash/jpeg/decode', '@jsquash/webp/encode', '@jsquash/webp/decode', 'wasm-feature-detect'] },
  server: { watch: { ignored: ['**/.perf-build/**', '**/.freebuff/**', '**/dist/**'] } },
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

