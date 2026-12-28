//! The browser side of the store: what `wasm32-unknown-unknown` cannot do for
//! itself, and the flat API a hand-written JS glue calls.
//!
//! There is no wasm-bindgen in this build. Every entry point is a plain
//! `extern "C"` function taking integers and pointers into linear memory, and
//! the four things the crate needs from the host are imported from a module
//! called `fxio` (see `scripts/wasm-store/glue.ts`):
//!
//! * `fxio_read_at` / `fxio_write_at` / `fxio_flush` / `fxio_size`: the OPFS
//!   scratch file, through a `FileSystemSyncAccessHandle` the worker opened.
//!   `createSyncAccessHandle` only exists in a worker, which is why the store
//!   lives in one.
//! * `fxio_now_ms`: the clock (`std::time::Instant` panics on this target).
//! * `navigator.storage.estimate()` values arrive through
//!   `fx_set_storage_estimate` instead of an import (the glue already awaits
//!   them before it builds the store).
//! * `fxio_log`: a line in the worker's console, for panics and store errors.
//!
//! Everything above this file (allocator, CRC, LZ4, tiers, LRU, mips) is the
//! same code the native build runs and the native tests cover.

use std::collections::HashMap;

use crate::format::PixelFormat;
use crate::scratch::FileBackend;
use crate::store::{HotCompression, StreamBuffers, TileBuffer, TileClass, TileError, TileHandle, TileStore, TileStoreConfig};

#[link(wasm_import_module = "fxio")]
unsafe extern "C" {
	pub fn fxio_now_ms() -> f64;
	fn fxio_read_at(ptr: *mut u8, len: u32, offset: f64) -> i32;
	fn fxio_write_at(ptr: *const u8, len: u32, offset: f64) -> i32;
	fn fxio_flush() -> i32;
	fn fxio_size() -> f64;
	fn fxio_log(ptr: *const u8, len: u32);
}

pub(crate) fn log(message: &str) {
	// SAFETY: the pointer/length pair is valid for the duration of the call and
	// the host only reads it.
	unsafe { fxio_log(message.as_ptr(), message.len() as u32) };
}

/// The scratch file, as an OPFS sync access handle behind the `fxio` imports.
///
/// One handle for the whole store, read and written synchronously: there are
/// no threads in this build, so the native reason for a [`ReadPool`]
/// (Windows serialises I/O on one handle) does not apply.
///
/// [`ReadPool`]: crate::readpool::ReadPool
pub(crate) struct OpfsBackend;

impl OpfsBackend {
	pub fn new() -> Self {
		Self
	}
}

impl FileBackend for OpfsBackend {
	fn read_at(&self, buf: &mut [u8], offset: u64) -> std::io::Result<()> {
		let want = buf.len();
		// SAFETY: `buf` is a live, writable slice of at least `want` bytes.
		let got = unsafe { fxio_read_at(buf.as_mut_ptr(), want as u32, offset as f64) };
		if got < 0 {
			return Err(std::io::Error::other("OPFS read failed"));
		}
		if got as usize != want {
			return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
		}
		Ok(())
	}

	fn write_at(&self, data: &[u8], offset: u64) -> std::io::Result<()> {
		let want = data.len();
		// SAFETY: `data` is a live, readable slice of `want` bytes.
		let wrote = unsafe { fxio_write_at(data.as_ptr(), want as u32, offset as f64) };
		if wrote != want as i32 {
			return Err(std::io::Error::other(format!("OPFS wrote {wrote} of {want} bytes")));
		}
		Ok(())
	}

	fn flush(&self) -> std::io::Result<()> {
		// SAFETY: no arguments but the shared access handle.
		if unsafe { fxio_flush() } < 0 {
			return Err(std::io::Error::other("OPFS flush failed"));
		}
		Ok(())
	}

	fn size(&self) -> std::io::Result<u64> {
		// SAFETY: no arguments but the shared access handle.
		let size = unsafe { fxio_size() };
		if size < 0.0 {
			return Err(std::io::Error::other("OPFS size failed"));
		}
		Ok(size as u64)
	}
}

// ---------------------------------------------------------------------------
// The exported store
// ---------------------------------------------------------------------------

/// One open store plus the handles the JS side holds by number.
///
/// Fotox's store hands out reference-counted [`TileHandle`]s; the browser side
/// has no `Arc`, so this table is the owner: `fx_evict` removes the handle,
/// which drops the tile and frees its scratch extent.
pub struct WasmStore {
	compression: HashMap<u32, HotCompression>,
	next_compression: u32,
	store: TileStore,
	tiles: HashMap<u32, TileHandle>,
	next_tile: u32,
	buffers: StreamBuffers,
	last_error: String,
}

impl WasmStore {
	fn new(hot_bytes: u64, warm_bytes: u64, scratch_limit: u64) -> Self {
		let config = TileStoreConfig {
			hot_budget: hot_bytes,
			warm_budget: warm_bytes,
			// Unused in the browser: the worker already opened the file.
			scratch_dir: std::path::PathBuf::new(),
			scratch_limit,
			// Ignored on wasm (no thread); `pump` does the trimming.
			background_trim: true,
		};
		Self {
			compression: HashMap::new(), next_compression: 1,
			store: TileStore::new(config).expect("tile store"),
			tiles: HashMap::new(),
			next_tile: 1,
			buffers: StreamBuffers::default(),
			last_error: String::new(),
		}
	}

	fn put(&mut self, bytes: &[u8]) -> i32 {
		if bytes.len() != PixelFormat::Rgba8.tile_bytes() {
			self.last_error = format!("tile is {} bytes, expected {}", bytes.len(), PixelFormat::Rgba8.tile_bytes());
			return -2;
		}
		self.put_owned(bytes.to_vec().into_boxed_slice())
	}

	fn put_owned(&mut self, bytes: Box<[u8]>) -> i32 {
		let buffer = match TileBuffer::from_bytes(PixelFormat::Rgba8, bytes) {
			Ok(buffer) => buffer,
			Err(e) => {
				self.last_error = e.to_string();
				return -2;
			}
		};
		let handle = self.store.insert(buffer, TileClass::Authoritative);
		self.keep(handle)
	}

	fn keep(&mut self, handle: TileHandle) -> i32 {
		let id = self.next_tile;
		self.next_tile += 1;
		self.tiles.insert(id, handle);
		id as i32
	}

	/// Decode one tile into `out`. Positive = bytes written; -1 = evicted;
	/// -2 = bad arguments; -3 = other error (see [`Self::last_error`]).
	fn get(&mut self, id: u32, out: *mut u8, cap: u32, streaming: bool) -> i32 {
		let Some(handle) = self.tiles.get(&id) else {
			return -1;
		};
		let loaded = if streaming {
			// One-pass reader: decodes into a buffer the store reuses, and
			// leaves the tiers alone (Fotox's save path).
			self.store.read_streaming(handle, &mut self.buffers, |bytes| {
				let n = bytes.len();
				if n > cap as usize {
					return -2;
				}
				// SAFETY: the caller passed a writable buffer of `cap` bytes.
				unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, n) };
				n as i32
			})
		} else {
			match self.store.get(handle) {
				Ok(buffer) => {
					let bytes = buffer.bytes();
					if bytes.len() > cap as usize {
						return -2;
					}
					// SAFETY: the caller passed a writable buffer of `cap` bytes.
					unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) };
					Ok(bytes.len() as i32)
				}
				Err(TileError::Evicted) => Ok(-1),
				Err(e) => {
					self.last_error = e.to_string();
					Ok(-3)
				}
			}
		};
		match loaded {
			Ok(value) => value,
			Err(e) => {
				self.last_error = e.to_string();
				-3
			}
		}
	}

	/// Composite a coverage mask into tile `id` and insert the result as a
	/// **new** tile, leaving `id` untouched (tiles are immutable, so the caller
	/// can hold the old one for undo and drop it when it is no longer needed).
	///
	/// Returns the new tile's id, or a negative error code.
	#[allow(clippy::too_many_arguments)]
	fn blend_mask(
		&mut self,
		id: u32,
		mask: &[u8],
		mask_w: u32,
		mask_h: u32,
		ox: i32,
		oy: i32,
		color: u32,
		alpha: u32,
		mode: u32,
		clip: Option<[i64; 4]>,
	) -> i32 {
		let Some(handle) = self.tiles.get(&id).cloned() else {
			return -1;
		};
		let mut pixels = match self.store.get(&handle) {
			Ok(buffer) => buffer.bytes().to_vec(),
			Err(TileError::Evicted) => return -1,
			Err(e) => {
				self.last_error = e.to_string();
				return -3;
			}
		};
		match self.apply_mask(&mut pixels, mask, mask_w, mask_h, ox, oy, color, alpha, mode, clip) {
			Ok(()) => {}
			Err(code) => return code,
		}
		self.put(&pixels)
	}

	/// The same composite, on pixels the caller already has: a tile that is not
	/// in the store yet (a stroke's first touch of it) costs one copy here
	/// instead of a temporary tile, a store round trip and an eviction.
	#[allow(clippy::too_many_arguments)]
	fn blend_new(
		&mut self,
		pixels: &[u8],
		mask: &[u8],
		mask_w: u32,
		mask_h: u32,
		ox: i32,
		oy: i32,
		color: u32,
		alpha: u32,
		mode: u32,
		clip: Option<[i64; 4]>,
	) -> i32 {
		let side = crate::TILE_SIZE as usize;
		if pixels.len() != side * side * 4 {
			self.last_error = format!("tile is {} bytes, expected {}", pixels.len(), side * side * 4);
			return -2;
		}
		let mut out = pixels.to_vec();
		match self.apply_mask(&mut out, mask, mask_w, mask_h, ox, oy, color, alpha, mode, clip) {
			Ok(()) => {}
			Err(code) => return code,
		}
		self.put(&out)
	}

	#[allow(clippy::too_many_arguments)]
	fn apply_mask(
		&mut self,
		pixels: &mut [u8],
		mask: &[u8],
		mask_w: u32,
		mask_h: u32,
		ox: i32,
		oy: i32,
		color: u32,
		alpha: u32,
		mode: u32,
		clip: Option<[i64; 4]>,
	) -> Result<(), i32> {
		if mask_w == 0 || mask_h == 0 || mask.len() != (mask_w as usize) * (mask_h as usize) {
			self.last_error = format!("mask is {} bytes for {mask_w}x{mask_h}", mask.len());
			return Err(-2);
		}
		let side = crate::TILE_SIZE as usize;
		let rgba = [
			(color & 0xff) as u8,
			(color >> 8 & 0xff) as u8,
			(color >> 16 & 0xff) as u8,
			(color >> 24 & 0xff) as u8,
		];
		crate::blend::blend_mask(
			pixels,
			side,
			side,
			mask,
			mask_w as usize,
			mask_h as usize,
			i64::from(ox),
			i64::from(oy),
			rgba,
			alpha.min(255) as u8,
			(mode & 0xff) as u8,
			clip,
		);
		Ok(())
	}

	fn stats(&self) -> [u64; 11] {
		let s = self.store.stats();
		[
			s.live_tiles,
			s.hot_tiles,
			s.hot_bytes,
			s.warm_tiles,
			s.warm_bytes,
			s.cold_tiles,
			s.cold_bytes,
			s.evicted_tiles,
			self.store.scratch_used(),
			u64::from(s.scratch_full),
			self.tiles.len() as u64,
		]
	}
}

fn store_mut<'a>(handle: u32) -> Option<&'a mut WasmStore> {
	if handle == 0 {
		return None;
	}
	// SAFETY: every non-zero handle came from `fx_store_new`, which leaked a
	// `Box<WasmStore>`; the JS glue is single-threaded and never uses one after
	// `fx_store_free`.
	Some(unsafe { &mut *(handle as *mut WasmStore) })
}

fn copy_out(text: &str, out: *mut u8, cap: u32) -> u32 {
	let bytes = text.as_bytes();
	let n = bytes.len().min(cap as usize);
	// SAFETY: the caller passed a writable buffer of `cap` bytes.
	unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, n) };
	n as u32
}

/// API version: bump when an export's meaning changes.
#[unsafe(no_mangle)]
pub extern "C" fn fx_version() -> u32 {
	1
}

/// Bytes of linear memory for the caller to fill (tile pixels, mostly).
#[unsafe(no_mangle)]
pub extern "C" fn fx_alloc(len: u32) -> u32 {
	let mut buffer = vec![0u8; len as usize].into_boxed_slice();
	let ptr = buffer.as_mut_ptr() as u32;
	std::mem::forget(buffer);
	ptr
}

/// Make room for `len` more bytes in one step and give them back to the
/// allocator, which serves later requests from them. 0 when memory is full.
#[unsafe(no_mangle)]
pub extern "C" fn fx_reserve(len: u32) -> u32 {
	let mut block: Vec<u8> = Vec::new();
	let ok = block.try_reserve_exact(len as usize).is_ok();
	std::hint::black_box(block.as_ptr());
	ok as u32
}

/// Free a block from [`fx_alloc`]. `len` must be the same value.
#[unsafe(no_mangle)]
pub extern "C" fn fx_free(ptr: u32, len: u32) {
	if ptr == 0 {
		return;
	}
	// SAFETY: `ptr`/`len` came from `fx_alloc(len)` and are freed once.
	drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr as *mut u8, len as usize)) });
}

#[unsafe(no_mangle)]
pub extern "C" fn fx_store_new(hot_mb: u32, warm_mb: u32, scratch_limit_mb: u32) -> u32 {
	let store = WasmStore::new(
		hot_mb as u64 * 1024 * 1024,
		warm_mb as u64 * 1024 * 1024,
		scratch_limit_mb as u64 * 1024 * 1024,
	);
	Box::into_raw(Box::new(store)) as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn fx_store_free(handle: u32) {
	if handle == 0 {
		return;
	}
	// SAFETY: `handle` came from `fx_store_new` and is freed once.
	drop(unsafe { Box::from_raw(handle as *mut WasmStore) });
}

/// Insert one 256² RGBA8 tile. Returns its id, or a negative error code.
#[unsafe(no_mangle)]
pub extern "C" fn fx_put(handle: u32, ptr: u32, len: u32) -> i32 {
	let Some(store) = store_mut(handle) else { return -2 };
	// SAFETY: the caller passes a buffer of `len` bytes in linear memory.
	let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
	store.put(bytes)
}

/// Room for one tile's pixels, for [`fx_put_buffer`]. Not cleared: the caller
/// writes every byte before handing it over.
#[unsafe(no_mangle)]
pub extern "C" fn fx_tile_buffer() -> u32 {
	let layout = std::alloc::Layout::array::<u8>(PixelFormat::Rgba8.tile_bytes()).unwrap();
	// SAFETY: the layout's size is not zero.
	unsafe { std::alloc::alloc(layout) as u32 }
}

/// Insert a tile without copying it: the store owns the buffer from here on,
/// also when this fails.
#[unsafe(no_mangle)]
pub extern "C" fn fx_put_buffer(handle: u32, ptr: u32) -> i32 {
	// SAFETY: `ptr` came from `fx_tile_buffer`, which allocates exactly this layout, and is filled.
	let bytes = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr as *mut u8, PixelFormat::Rgba8.tile_bytes())) };
	let Some(store) = store_mut(handle) else { return -2 };
	store.put_owned(bytes)
}

/// Insert a tile as a packed block: one of [`fx_tile_pack`]'s, or a project file's own (tag 4).
/// `pixels` is 0, or the same tile unpacked in a buffer of [`fx_tile_buffer`], which the store owns from here on.
#[unsafe(no_mangle)]
pub extern "C" fn fx_put_packed(handle: u32, ptr: u32, len: u32, pixels: u32) -> i32 {
	// SAFETY: `pixels` came from `fx_tile_buffer`, which allocates exactly this layout, and is filled.
	let hot = (pixels != 0).then(|| unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(pixels as *mut u8, PixelFormat::Rgba8.tile_bytes())) });
	let Some(store) = store_mut(handle) else { return -2 };
	if len == 0 || len as usize > PixelFormat::Rgba8.tile_bytes() + 1 { return -2; }
	// SAFETY: the caller passes a buffer of `len` bytes in linear memory.
	let block = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
	let hot = hot.and_then(|bytes| TileBuffer::from_bytes(PixelFormat::Rgba8, bytes).ok());
	let handle = store.store.insert_packed(TileClass::Authoritative, block.into(), hot);
	store.keep(handle)
}

/// Check a project file's tile chunk against its CRC-32 and inflate it into the
/// 256x256 tile at `dst`. -1: the checksum is wrong; -3: it is not a tile of `w * h`.
#[unsafe(no_mangle)]
pub extern "C" fn fx_file_tile(src: u32, len: u32, crc: u32, w: u32, h: u32, dst: u32) -> i32 {
	// SAFETY: the caller passes `len` readable bytes and one writable tile.
	let (input, output) = unsafe { (std::slice::from_raw_parts(src as *const u8, len as usize), std::slice::from_raw_parts_mut(dst as *mut u8, 256 * 256 * 4)) };
	if crc32fast::hash(input) != crc { return -1; }
	if crate::codec::inflate_tile(input, w as usize, h as usize, output) { 0 } else { -3 }
}

/// Read one tile back into `out`.
#[unsafe(no_mangle)]
pub extern "C" fn fx_get(handle: u32, id: u32, out: u32, cap: u32) -> i32 {
	let Some(store) = store_mut(handle) else { return -2 };
	store.get(id, out as *mut u8, cap, false)
}

/// Read one tile without changing which tier it is in.
#[unsafe(no_mangle)]
pub extern "C" fn fx_get_streaming(handle: u32, id: u32, out: u32, cap: u32) -> i32 {
	let Some(store) = store_mut(handle) else { return -2 };
	store.get(id, out as *mut u8, cap, true)
}

/// Composite a coverage mask (one byte per pixel) into tile `id` and return the
/// id of the resulting new tile; `id` itself is unchanged.
///
/// Colour is `0xAABBGGRR` (little-endian RGBA, as `ImageData` orders it) and
/// `alpha` is 0..255 on top of the mask's own coverage. The mask is a flat
/// `mask_w * mask_h` byte buffer placed with its top-left at (`ox`, `oy`).
///
/// `mode` is 0 for source-over and 1 for destination-out (erase); anything else
/// is refused. `clip` is a pointer to four `i32` (`x0, y0, x1, y1` in tile
/// space) or 0 for the whole tile.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn fx_blend_mask(
	handle: u32,
	id: u32,
	mask_ptr: u32,
	mask_len: u32,
	mask_w: u32,
	mask_h: u32,
	ox: i32,
	oy: i32,
	color: u32,
	alpha: u32,
	mode: u32,
	clip_ptr: u32,
) -> i32 {
	let Some(store) = store_mut(handle) else { return -2 };
	if mode > 1 {
		store.last_error = format!("unknown blend mode {mode}");
		return -2;
	}
	// SAFETY: the caller passes a buffer of `mask_len` bytes in linear memory,
	// and either 0 or four readable `i32`s at `clip_ptr`.
	let mask = unsafe { std::slice::from_raw_parts(mask_ptr as *const u8, mask_len as usize) };
	let clip = if clip_ptr == 0 {
		None
	} else {
		// SAFETY: see above; the glue writes exactly four words there.
		let words = unsafe { std::slice::from_raw_parts(clip_ptr as *const i32, 4) };
		Some([
			i64::from(words[0]),
			i64::from(words[1]),
			i64::from(words[2]),
			i64::from(words[3]),
		])
	};
	store.blend_mask(id, mask, mask_w, mask_h, ox, oy, color, alpha, mode, clip)
}

/// Composite a coverage mask into raw pixels and insert the result as a new
/// tile. Same arguments as [`fx_blend_mask`], except that the pixels to blend
/// into are the `len` bytes at `ptr` instead of a stored tile — the path a
/// stroke takes the first time it touches a tile. The source tile's bytes are
/// never modified, so they are still exactly what was written.
///
/// Returns the new tile's id, or a negative error code.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn fx_blend_mask_new(
	handle: u32,
	ptr: u32,
	len: u32,
	mask_ptr: u32,
	mask_len: u32,
	mask_w: u32,
	mask_h: u32,
	ox: i32,
	oy: i32,
	color: u32,
	alpha: u32,
	mode: u32,
	clip_ptr: u32,
) -> i32 {
	let Some(store) = store_mut(handle) else { return -2 };
	if mode > 1 {
		store.last_error = format!("unknown blend mode {mode}");
		return -2;
	}
	// SAFETY: the caller passes `len` readable bytes and `mask_len` readable
	// bytes at those addresses, and either 0 or four readable `i32`s.
	let pixels = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
	let mask = unsafe { std::slice::from_raw_parts(mask_ptr as *const u8, mask_len as usize) };
	let clip = if clip_ptr == 0 {
		None
	} else {
		// SAFETY: see above; the glue writes exactly four words there.
		let words = unsafe { std::slice::from_raw_parts(clip_ptr as *const i32, 4) };
		Some([
			i64::from(words[0]),
			i64::from(words[1]),
			i64::from(words[2]),
			i64::from(words[3]),
		])
	};
	store.blend_new(pixels, mask, mask_w, mask_h, ox, oy, color, alpha, mode, clip)
}

/// Drop the store's reference to a tile: its RAM copy and its scratch extent.
#[unsafe(no_mangle)]
pub extern "C" fn fx_evict(handle: u32, id: u32) -> i32 {
	let Some(store) = store_mut(handle) else { return -2 };
	store.tiles.remove(&id).map_or(-1, |_| 0)
}

/// Retain an immutable tile for a worker-owned scene, independent of JS GC.
#[unsafe(no_mangle)]
pub extern "C" fn fx_retain(handle: u32, id: u32) -> i32 {
    let Some(store) = store_mut(handle) else { return -2 };
    let Some(tile) = store.tiles.get(&id).cloned() else { return -1 };
    let next = store.next_tile;
    store.next_tile += 1;
    store.tiles.insert(next, tile);
    next as i32
}

/// A bounded Gaussian block, including halo, with an explicit Rust reference.
#[unsafe(no_mangle)]
pub extern "C" fn fx_gaussian_rgba(src: u32, len: u32, width: u32, height: u32, radius: f64, dst: u32, dst_len: u32) -> i32 {
    if src == 0 || dst == 0 || src == dst { return -2; }
    // SAFETY: the worker allocates disjoint live buffers of these lengths.
    let input = unsafe { std::slice::from_raw_parts(src as *const u8, len as usize) };
    let output = unsafe { std::slice::from_raw_parts_mut(dst as *mut u8, dst_len as usize) };
    crate::region::gaussian_rgba(input, width as usize, height as usize, radius, output).map_or(-2, |_| 0)
}

/// Quantize one sparse 64-square coverage tile using the preview's arithmetic.
#[unsafe(no_mangle)]
pub extern "C" fn fx_coverage_alpha(cov: u32, depth: u32, length: u32, x: i32, y: i32, amount: f64, cell: f64, out: u32) -> i32 {
    if cov == 0 || out == 0 || length > 4096 { return -2; }
    // SAFETY: all live, disjoint buffers are allocated by the worker glue.
    let samples = unsafe { std::slice::from_raw_parts(cov as *const f32, length as usize) };
    let depths = if depth == 0 { None } else { Some(unsafe { std::slice::from_raw_parts(depth as *const f32, length as usize) }) };
    let pixels = unsafe { std::slice::from_raw_parts_mut(out as *mut u8, length as usize) };
    crate::coverage::coverage_alpha(samples, depths, x, y, amount, cell, pixels) as i32
}

/// Quantize and place one 64-square coverage tile into the final mask. Keeps
/// the row clipping/copies inside WASM instead of allocating thousands of JS
/// subarray views for a wide stroke.
#[unsafe(no_mangle)]
pub extern "C" fn fx_coverage_mask(cov: u32, depth: u32, x: i32, y: i32, amount: f64, cell: f64,
    out: u32, mx: i32, my: i32, width: u32, height: u32) -> i32 {
    if cov == 0 || out == 0 || width == 0 || height == 0 { return -2; }
    let Some(length) = (width as usize).checked_mul(height as usize) else { return -2 };
    // SAFETY: worker allocations are disjoint and sized for one coverage tile
    // and the complete mask. Clipped rows stay inside the latter's extent.
    let samples = unsafe { std::slice::from_raw_parts(cov as *const f32, 4096) };
    let depths = if depth == 0 { None } else { Some(unsafe { std::slice::from_raw_parts(depth as *const f32, 4096) }) };
    let output = unsafe { std::slice::from_raw_parts_mut(out as *mut u8, length) };
    let mut alpha = [0u8; 4096];
    let count = crate::coverage::coverage_alpha(samples, depths, x, y, amount, cell, &mut alpha);
    let x0 = i64::from(x).max(i64::from(mx));
    let x1 = (i64::from(x) + 64).min(i64::from(mx) + i64::from(width));
    let y0 = i64::from(y).max(i64::from(my));
    let y1 = (i64::from(y) + 64).min(i64::from(my) + i64::from(height));
    if x1 > x0 && y1 > y0 {
        for row in y0..y1 {
            let from = ((row - i64::from(y)) * 64 + x0 - i64::from(x)) as usize;
            let to = ((row - i64::from(my)) * i64::from(width) + x0 - i64::from(mx)) as usize;
            output[to..to + (x1 - x0) as usize].copy_from_slice(&alpha[from..from + (x1 - x0) as usize]);
        }
    }
    count as i32
}

/// Blend one sparse coverage tile directly into a staged destination tile.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn fx_blend_coverage(
    dst: u32,
    dst_len: u32,
    tile_x: i32,
    tile_y: i32,
    descriptors: u32,
    count: u32,
    color: u32,
    alpha: u32,
    mode: u32,
    clip_ptr: u32,
    amount: f64,
    cell: f64,
) -> i32 {
    if dst == 0 || dst_len != crate::format::TILE_PIXELS as u32 * 4
        || descriptors == 0 || count == 0 || count > 16 || mode > 1
        || !amount.is_finite() || !cell.is_finite() || (amount > 0.0 && cell <= 0.0)
    {
        return -2;
    }
    // SAFETY: the worker owns disjoint, live buffers of these fixed sizes.
    let pixels = unsafe { std::slice::from_raw_parts_mut(dst as *mut u8, dst_len as usize) };
    let words = unsafe { std::slice::from_raw_parts(descriptors as *const i32, count as usize * 4) };
    let coverage: Vec<_> = words.chunks_exact(4).map(|entry| {
        let cov = entry[2] as u32;
        let depth = entry[3] as u32;
        let samples = unsafe { std::slice::from_raw_parts(cov as *const f32, 4096) };
        let depths = if depth == 0 { None } else {
            Some(unsafe { std::slice::from_raw_parts(depth as *const f32, 4096) })
        };
        crate::coverage_blend::CoverageTile { x: entry[0], y: entry[1], cov: samples, depth: depths }
    }).collect();
    let clip = if clip_ptr == 0 {
        None
    } else {
        // SAFETY: the worker writes four i32 clip bounds before calling.
        let words = unsafe { std::slice::from_raw_parts(clip_ptr as *const i32, 4) };
        Some([i64::from(words[0]), i64::from(words[1]), i64::from(words[2]), i64::from(words[3])])
    };
    let rgba = [
        (color & 0xff) as u8,
        (color >> 8 & 0xff) as u8,
        (color >> 16 & 0xff) as u8,
        (color >> 24 & 0xff) as u8,
    ];
    crate::coverage_blend::blend_coverage(
        pixels, tile_x, tile_y, &coverage, rgba, alpha.min(255) as u8,
        mode as u8, clip, amount, cell,
    ) as i32
}

/// Stream into a bounded upload buffer and premultiply in linear memory.
fn premultiply_plain(pixels: &mut [u8]) {
    for p in pixels.chunks_exact_mut(4) {
        let alpha = u32::from(p[3]);
        for channel in &mut p[..3] { *channel = ((u32::from(*channel) * alpha + 127) / 255) as u8; }
    }
}

/// `(colour * alpha + 127) / 255`, rounded down, for every colour byte.
fn premultiply(pixels: &mut [u8]) {
    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::*;
        // x / 255 == (x + 1 + (x >> 8)) >> 8 for every x below 65535, and x is at most 255 * 255 + 127.
        let scale = |v: v128| {
            let x = u16x8_add(v, u16x8_splat(127));
            u16x8_shr(u16x8_add(u16x8_add(x, u16x8_splat(1)), u16x8_shr(x, 8)), 8)
        };
        let mut blocks = pixels.chunks_exact_mut(16);
        for block in &mut blocks {
            // SAFETY: `block` is sixteen bytes; these loads and stores have no alignment requirement.
            unsafe {
                let at = block.as_mut_ptr() as *mut v128;
                let px = v128_load(at);
                // Alpha times 255 over 255 is itself.
                let alpha = v128_or(u8x16_shuffle::<3, 3, 3, 3, 7, 7, 7, 7, 11, 11, 11, 11, 15, 15, 15, 15>(px, px), u32x4_splat(0xff00_0000));
                v128_store(at, u8x16_narrow_i16x8(scale(u16x8_extmul_low_u8x16(px, alpha)), scale(u16x8_extmul_high_u8x16(px, alpha))));
            }
        }
        premultiply_plain(blocks.into_remainder());
    }
    #[cfg(not(target_feature = "simd128"))]
    premultiply_plain(pixels);
}

#[unsafe(no_mangle)]
pub extern "C" fn fx_get_premultiplied(handle: u32, id: u32, out: u32, cap: u32) -> i32 {
    let Some(store) = store_mut(handle) else { return -2 };
    let n = store.get(id, out as *mut u8, cap, true);
    if n < 0 { return n; }
    // SAFETY: get filled this caller-owned staging buffer; source is immutable.
    let pixels = unsafe { std::slice::from_raw_parts_mut(out as *mut u8, n as usize) };
    premultiply(pixels);
    n
}

/// Copy a tile's packed block into `out` and return its length, for a worker that
/// unpacks it. 0: it has none (its pixels are at hand, or it is on disk only).
#[unsafe(no_mangle)]
pub extern "C" fn fx_get_packed(handle: u32, id: u32, out: u32, cap: u32) -> i32 {
    let Some(store) = store_mut(handle) else { return -2 };
    let Some(tile) = store.tiles.get(&id) else { return -1 };
    let Some(block) = store.store.packed_block(tile) else { return 0 };
    if block.len() > cap as usize { return 0; }
    // SAFETY: the caller passed a writable buffer of `cap` bytes.
    unsafe { std::ptr::copy_nonoverlapping(block.as_ptr(), out as *mut u8, block.len()) };
    block.len() as i32
}

/// [`fx_tile_unpack`], then premultiplied: what [`fx_get_premultiplied`] gives.
#[unsafe(no_mangle)]
pub extern "C" fn fx_tile_unpack_premultiplied(src: u32, len: u32, dst: u32) -> i32 {
    let n = fx_tile_unpack(src, len, dst);
    // SAFETY: fx_tile_unpack filled this whole tile.
    if n > 0 { premultiply(unsafe { std::slice::from_raw_parts_mut(dst as *mut u8, n as usize) }); }
    n
}

/// Run trimming for up to `budget_ms`. Returns how many tiles moved tiers.
#[unsafe(no_mangle)]
pub extern "C" fn fx_pump(handle: u32, budget_ms: f64) -> u32 {
	let Some(store) = store_mut(handle) else { return 0 };
	store.store.pump(budget_ms)
}

#[unsafe(no_mangle)]
pub extern "C" fn fx_pump_warm(handle: u32, budget_ms: f64) -> u32 {
	store_mut(handle).map_or(0, |s| s.store.pump_warm(budget_ms))
}

/// IDs are tickets, not tile handles. Only the owner invokes these exports.
#[unsafe(no_mangle)]
pub extern "C" fn fx_compression_begin(handle: u32, out: u32, max: u32) -> u32 {
	let Some(s) = store_mut(handle) else { return 0 };
	let limit = (max as usize).min(16).saturating_sub(s.compression.len());
	let jobs = s.store.prepare_compression(limit);
	let count = jobs.len();
	for (index, job) in jobs.into_iter().enumerate() {
		let id = s.next_compression;
		s.next_compression = s.next_compression.checked_add(1).expect("compression ticket id exhausted");
		s.compression.insert(id, job);
		unsafe { (out as *mut u32).add(index).write(id); }
	}
	count as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn fx_compression_read(handle: u32, ticket: u32, out: u32, cap: u32) -> i32 {
	let Some(s) = store_mut(handle) else { return -1 };
	let Some(job) = s.compression.get(&ticket) else { return -1 };
	if job.bytes().len() > cap as usize { return -2; }
	unsafe { std::ptr::copy_nonoverlapping(job.bytes().as_ptr(), out as *mut u8, job.bytes().len()); }
	job.bytes().len() as i32
}

#[unsafe(no_mangle)]
pub extern "C" fn fx_compression_finish(handle: u32, ticket: u32, block: u32, len: u32) -> i32 {
	let Some(s) = store_mut(handle) else { return -1 };
	let Some(job) = s.compression.remove(&ticket) else { return -1 };
	if len == 0 { return 0; } // cancellation drops the ticket's entry/pixel pins
	if len as usize > lz4_flex::block::get_maximum_output_size(job.bytes().len()) { return -2; }
	let bytes = unsafe { std::slice::from_raw_parts(block as *const u8, len as usize) }.to_vec();
	i32::from(s.store.finish_compression(job, bytes))
}

/// One full trim pass, as the native background thread would do it.
#[unsafe(no_mangle)]
pub extern "C" fn fx_trim(handle: u32) -> u32 {
	let Some(store) = store_mut(handle) else { return 0 };
	let before = store.store.stats();
	store.store.trim();
	let after = store.store.stats();
	(before.hot_tiles.saturating_sub(after.hot_tiles)
		+ before.warm_tiles.saturating_sub(after.warm_tiles)
		+ before.cold_tiles.saturating_sub(after.cold_tiles)) as u32
}

/// Write the counters as `u64` words: live, hot_tiles, hot_bytes, warm_tiles,
/// warm_bytes, cold_tiles, cold_bytes, evicted_tiles, scratch_used,
/// scratch_full, handles.
#[unsafe(no_mangle)]
pub extern "C" fn fx_stats(handle: u32, out: u32, words: u32) -> u32 {
	let Some(store) = store_mut(handle) else { return 0 };
	let stats = store.stats();
	let n = stats.len().min(words as usize);
	// SAFETY: the caller passes a u64-aligned buffer of at least `words` words.
	unsafe { std::ptr::copy_nonoverlapping(stats.as_ptr(), out as *mut u64, n) };
	n as u32
}

/// Bytes the OPFS scratch file physically holds (`getSize`), for the harness to
/// check that the workload really reached disk.
#[unsafe(no_mangle)]
pub extern "C" fn fx_scratch_size(handle: u32) -> f64 {
	let Some(store) = store_mut(handle) else { return -1.0 };
	store.store.scratch_size() as f64
}

/// The last error message, copied into `out` (not NUL-terminated).
#[unsafe(no_mangle)]
pub extern "C" fn fx_last_error(handle: u32, out: u32, cap: u32) -> u32 {
	let Some(store) = store_mut(handle) else { return 0 };
	let text = store.last_error.clone();
	copy_out(&text, out as *mut u8, cap)
}

/// Pack a 256x256 RGBA8 tile with planar LZ4 / sparse 32x32 cell encoding (Part 10.5-10.6).
#[unsafe(no_mangle)]
pub extern "C" fn fx_tile_pack(src: u32, dst: u32, cap: u32) -> i32 {
	let input = unsafe { std::slice::from_raw_parts(src as *const u8, 256 * 256 * 4) };
	let output = unsafe { std::slice::from_raw_parts_mut(dst as *mut u8, cap as usize) };
	crate::codec::pack_tile(input, output)
}

/// Unpack a tagged tile block (`0` raw, `1` flat LZ4, `2` planar LZ4, `3` sparse cells, `4` a project file's).
#[unsafe(no_mangle)]
pub extern "C" fn fx_tile_unpack(src: u32, len: u32, dst: u32) -> i32 {
	let input = unsafe { std::slice::from_raw_parts(src as *const u8, len as usize) };
	let output = unsafe { std::slice::from_raw_parts_mut(dst as *mut u8, 256 * 256 * 4) };
	crate::codec::unpack_tile(input, output)
}

/// LZ4 block compress, for the codec comparison: `-1` if `dst` is too small.
#[unsafe(no_mangle)]
pub extern "C" fn fx_lz4_compress(src: u32, len: u32, dst: u32, cap: u32) -> i32 {
	// SAFETY: the caller passes live buffers of these lengths.
	let input = unsafe { std::slice::from_raw_parts(src as *const u8, len as usize) };
	let compressed = lz4_flex::block::compress(input);
	if compressed.len() > cap as usize {
		return -1;
	}
	// SAFETY: the caller passes a writable buffer of `cap` bytes.
	unsafe { std::ptr::copy_nonoverlapping(compressed.as_ptr(), dst as *mut u8, compressed.len()) };
	compressed.len() as i32
}

/// LZ4 block decompress into `dst`; returns the number of bytes written.
#[unsafe(no_mangle)]
pub extern "C" fn fx_lz4_decompress(src: u32, len: u32, dst: u32, cap: u32) -> i32 {
	// SAFETY: the caller passes live buffers of these lengths.
	let input = unsafe { std::slice::from_raw_parts(src as *const u8, len as usize) };
	let output = unsafe { std::slice::from_raw_parts_mut(dst as *mut u8, cap as usize) };
	match lz4_flex::block::decompress_into(input, output) {
		Ok(n) => n as i32,
		Err(_) => -1,
	}
}

/// Accumulate a disc dab into a 64x64 f32 coverage cell (Part 8.4).
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn fx_dab_disc(
	cov_ptr: u32,
	cell_x: i32,
	cell_y: i32,
	cx: f32,
	cy: f32,
	radius: f32,
	hardness: f32,
	flow: f32,
	mode: u32,
) -> i32 {
	if cov_ptr == 0 {
		return -2;
	}
	let cov = unsafe { std::slice::from_raw_parts_mut(cov_ptr as *mut f32, 4096) };
	crate::dab::dab_disc_cell(cov, cell_x, cell_y, cx, cy, radius, hardness, flow, mode)
}

/// Run a tile pixel kernel (`kernels.rs`) and compute `m4`, `m16`, solid and alphaBox in one call.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn fx_kernel(
	kernel_id: u32,
	src: u32,
	block_w: u32,
	block_h: u32,
	crop_x: u32,
	crop_y: u32,
	w: u32,
	h: u32,
	params_ptr: u32,
	params_len: u32,
	cov_ptr: u32,
	orig_ptr: u32,
	lock_alpha: u32,
	dst: u32,
	m4_out: u32,
	m16_out: u32,
	meta_out: u32,
) -> i32 {
	let bw = block_w as usize;
	let bh = block_h as usize;
	let tw = w as usize;
	let th = h as usize;
	let input = unsafe { std::slice::from_raw_parts(src as *const u8, bw * bh * 4) };
	let params = if params_ptr != 0 && params_len > 0 {
		unsafe { std::slice::from_raw_parts(params_ptr as *const u8, params_len as usize) }
	} else {
		&[]
	};
	let cov = if cov_ptr != 0 {
		Some(unsafe { std::slice::from_raw_parts(cov_ptr as *const u8, tw * th) })
	} else {
		None
	};
	let orig = if orig_ptr != 0 {
		Some(unsafe { std::slice::from_raw_parts(orig_ptr as *const u8, tw * th * 4) })
	} else {
		None
	};
	let output = unsafe { std::slice::from_raw_parts_mut(dst as *mut u8, 256 * 256 * 4) };
	let rc = crate::kernels::run_kernel(
		kernel_id, input, bw, bh, crop_x as usize, crop_y as usize, tw, th,
		params, cov, orig, lock_alpha != 0, output,
	);
	if rc != 0 {
		return rc;
	}
	if m4_out != 0 && m16_out != 0 {
		fx_mini(dst, 256, w, h, m4_out, m16_out, meta_out)
	} else {
		0
	}
}

/// Compute `m4` (ceil(w/4) x ceil(h/4)), `m16` (ceil(w/16) x ceil(h/16)),
/// solid colour and alphaBox in one pass over straight RGBA8 `src` (stride `stride_px`).
/// `meta_out` receives 6 `i32`s: `[has_solid, solid_word, x0, y0, x1, y1]` (`x0 < 0` = empty).
#[unsafe(no_mangle)]
pub extern "C" fn fx_mini(
	src: u32,
	stride_px: u32,
	w: u32,
	h: u32,
	m4_out: u32,
	m16_out: u32,
	meta_out: u32,
) -> i32 {
	let w = w as usize;
	let h = h as usize;
	let stride = stride_px as usize;
	if w == 0 || h == 0 || stride < w || w > 256 || h > 256 {
		return -2;
	}
	let mw = w.div_ceil(4);
	let mh = h.div_ceil(4);
	let nw = mw.div_ceil(4);
	let nh = mh.div_ceil(4);
	// SAFETY: caller provides live linear-memory buffers of the required sizes.
	let input = unsafe { std::slice::from_raw_parts(src as *const u8, stride * h * 4) };
	let m4 = unsafe { std::slice::from_raw_parts_mut(m4_out as *mut u8, mw * mh * 4) };
	let m16 = unsafe { std::slice::from_raw_parts_mut(m16_out as *mut u8, nw * nh * 4) };
	let meta = crate::mini::mini4(input, stride, w, h, m4);
	crate::mini::mini16(m4, mw, mh, m16);
	if meta_out != 0 {
		let out = unsafe { std::slice::from_raw_parts_mut(meta_out as *mut i32, 6) };
		match meta.solid {
			Some(word) => {
				out[0] = 1;
				out[1] = word as i32;
			}
			None => {
				out[0] = 0;
				out[1] = 0;
			}
		}
		match meta.alpha_box {
			Some([x0, y0, x1, y1]) => {
				out[2] = x0;
				out[3] = y0;
				out[4] = x1;
				out[5] = y1;
			}
			None => {
				out[2] = -1;
				out[3] = 0;
				out[4] = 0;
				out[5] = 0;
			}
		}
	}
	0
}

/// Push `navigator.storage.estimate()` into the store's disk-space guard.
#[unsafe(no_mangle)]
pub extern "C" fn fx_set_storage_estimate(free: f64, total: f64) {
	crate::health::set_storage_estimate(free as u64, total as u64);
	crate::budgets::set_total_ram(total as u64);
}

/// Install a panic hook that writes the message to the worker's console.
#[cfg(feature = "wasm-store")]
pub(crate) fn install_panic_hook() {
	std::panic::set_hook(Box::new(|info| {
		log(&format!("fx-tiles panic: {info}"));
	}));
}
