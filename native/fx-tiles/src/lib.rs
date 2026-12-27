//! # fx-tiles — the pixel storage layer of Fotox
//!
//! Everything that holds pixels holds them as **256×256 tiles** managed by a
//! [`TileStore`]. This crate knows nothing about layers, blend modes or GPUs.
//!
//! Core rules (see `docs/ARCHITECTURE.md` §3):
//!
//! 1. **Tiles are immutable.** Editing a tile means building a new
//!    [`TileBuffer`] and inserting it, which yields a new [`TileHandle`].
//!    Old handles stay valid while someone (e.g. the undo history) holds them.
//!    This is what makes undo, snapshots and background rendering cheap and safe.
//! 2. **Handles are reference counted (RAII).** Cloning a handle is cheap; the
//!    tile is freed when the last handle drops.
//! 3. **Residency is invisible to callers.** A tile may be hot (RAM), warm
//!    (LZ4-compressed in RAM), cold (on the scratch file) or backed by the
//!    source document file. [`TileStore::get`] always returns the pixels,
//!    possibly after decompressing or reading from disk.
//! 4. **Derived tiles are disposable.** Mip levels and caches are inserted as
//!    [`TileClass::Derived`]. Under memory pressure they are dropped instead of
//!    being written to disk, and `get` reports [`TileError::Evicted`] so the
//!    caller regenerates them. Scratch disk space is precious (see
//!    `docs/PERFORMANCE.md`).
//! 5. **Uniform tiles are not stored.** A fully transparent tile is
//!    [`TileSlot::Empty`], a single-colour tile is [`TileSlot::Solid`]. Only
//!    tiles with real content become [`TileSlot::Data`].
//!
//! ## The browser build
//!
//! `wasm32-unknown-unknown` has no threads and no filesystem. The parts that
//! need either are behind a small seam:
//!
//! * the scratch file is a [`scratch::FileBackend`] — `std::fs` natively, an
//!   OPFS sync access handle called through JS in the browser (`src/wasmio.rs`);
//! * trimming runs on a background thread natively and from
//!   [`TileStore::pump`] in the browser;
//! * disk space and machine memory come from Win32 natively and from
//!   `navigator.storage.estimate()` in the browser.
//!
//! The rest — allocator, CRC, LZ4, tiers, LRU, mips — is shared, and the
//! native `cargo test` covers it.

pub mod blend;
pub mod budgets;
pub mod codec;
pub mod coverage;
pub mod coverage_blend;
pub mod dab;
mod clock;
mod format;
pub mod health;
mod image;
pub mod iostats;
pub mod kernels;
pub mod mini;
mod mip;
#[cfg(not(target_arch = "wasm32"))]
pub mod readpool;
pub mod readstats;
pub mod region;
mod scratch;
mod store;
#[cfg(target_arch = "wasm32")]
mod wasmio;

pub use format::{PixelFormat, PixelValue, TILE_PIXELS, TILE_SIZE};
pub use image::{TileGrid, TileSlot, TiledImage, level_count_for};
pub use mip::{ChildPixels, downsample_2x2};
#[cfg(not(target_arch = "wasm32"))]
pub use readpool::ReadPool;
pub use store::{Backed, ProducerScope, StreamBuffers, TileBuffer, TileClass, TileError, TileHandle, TileId, TileSource, TileStore, TileStoreConfig, TileStoreStats};
#[cfg(target_arch = "wasm32")]
pub use wasmio::WasmStore;

/// The wasm entry point: installs the panic hook (a panic otherwise aborts with
/// no message) and reports the API version the glue checks.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn fx_init() -> u32 {
	wasmio::install_panic_hook();
	wasmio::fx_version()
}
