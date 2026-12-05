include!("src/commands.rs");

macro_rules! names {
    ($($command:ident),*) => {
        &[$(stringify!($command)),*]
    };
}

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(with_commands!(names))))
        .unwrap_or_else(|error| panic!("the desktop app cannot be built: {error}"));
}
