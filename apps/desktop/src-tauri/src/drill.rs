use crate::update::{AttemptId, Shell};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

fn noted(log: &Path, text: &str) {
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(log) {
        let _ = writeln!(file, "{} {text}", std::process::id());
    }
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
