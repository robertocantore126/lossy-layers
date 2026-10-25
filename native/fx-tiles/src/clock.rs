//! A monotonic millisecond clock that also exists on `wasm32-unknown-unknown`.
//!
//! `std::time::Instant::now` panics there ("time not implemented on this
//! platform"), and the trim loop needs to stop at a time budget, so the
//! browser build asks JS for `performance.now()` through the `fxio` import
//! module instead.

#[cfg(not(target_arch = "wasm32"))]
pub fn now_ms() -> f64 {
	use std::sync::OnceLock;
	use std::time::Instant;
	static START: OnceLock<Instant> = OnceLock::new();
	let start = START.get_or_init(Instant::now);
	start.elapsed().as_secs_f64() * 1e3
}

#[cfg(target_arch = "wasm32")]
pub fn now_ms() -> f64 {
	// SAFETY: `fxio_now_ms` is provided by scripts/wasm-store/glue.ts and only
	// reads the clock.
	unsafe { crate::wasmio::fxio_now_ms() }
}
