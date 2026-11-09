//! Lossy Layers in a desktop window, with its AI models run natively.
//!
//! The window is the web app unchanged. What this process adds is ONNX Runtime
//! with DirectML: the same model files the browser runs on WebGPU, run on the
//! GPU directly, which is what WebGPU in a page cannot match. The app's
//! segmenter asks for it when it finds itself inside Tauri and keeps its
//! browser path otherwise, so nothing here is required for the app to work.
//!
//! The service is model-agnostic on purpose: fetch or receive a model's files,
//! load a session, run it. Every model's pre- and post-processing stays in the
//! app's TypeScript, where the browser path already has it, so the two paths
//! cannot drift apart in anything but the arithmetic of the network itself.

mod comfy;
mod files;
mod ort_service;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(ort_service::State::default())
        .manage(files::Files::default())
        .invoke_handler(tauri::generate_handler![
            ort_service::ort_status,
            ort_service::ort_fetch,
            ort_service::ort_load,
            files::file_status,
            files::file_open_pick,
            files::file_save_pick,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lossy Layers");
}
