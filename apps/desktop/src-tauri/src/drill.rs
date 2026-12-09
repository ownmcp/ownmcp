use crate::update::{AttemptId, Shell};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

fn noted(log: &Path, text: &str) {
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(log) {
        let _ = writeln!(file, "{} {text}", std::process::id());
    }
}

struct Updater(PathBuf);

impl log::Log for Updater {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.target().starts_with("tauri_plugin_updater") && metadata.level() <= log::Level::Debug
    }

    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            noted(&self.0, &format!("log {}", record.args()));
        }
    }

    fn flush(&self) {}
}

pub fn start(app: &AppHandle) {
    let Ok(dir) = app.path().home_dir().map(|home| home.join("ownmcp-update-drill")) else {
        return;
    };
    let Ok(request) = std::fs::read_to_string(dir.join("request")) else {
        return;
    };
    let Some((attempt, version)) = request.trim().split_once(' ') else {
        return;
    };
    let (attempt, version) = (attempt.to_owned(), version.to_owned());
    let log: PathBuf = dir.join("log");
    if log::set_logger(Box::leak(Box::new(Updater(log.clone())))).is_ok() {
        log::set_max_level(log::LevelFilter::Debug);
    }
    noted(&log, &format!("version {}", app.package_info().version));
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let updates = handle.state::<Shell>();
        let checked = updates.check().await;
        noted(&log, &format!("check {}", serde_json::to_string(&checked).unwrap_or_default()));
        let Ok(attempt) = AttemptId::try_from(attempt) else {
            return;
        };
        let applied = updates.apply(attempt, &version).await;
        noted(&log, &format!("apply {}", serde_json::to_string(&applied).unwrap_or_default()));
    });
}
