fn main() {
    // The first CLI build also runs tauri-build, before the executable exists.
    std::fs::create_dir_all("target/bin").expect("prepare CLI resource directory");
    tauri_build::build()
}
