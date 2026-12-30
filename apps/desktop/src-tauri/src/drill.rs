use crate::links::Place;
use crate::update::Shell;
use crate::{WINDOW, go_to};
use serde::Deserialize;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager};

const PAGE: &str = include_str!("drill.js");

#[derive(Deserialize)]
struct Request {
    from: String,
    press: Option<String>,
}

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

fn request(app: &AppHandle) -> Option<(PathBuf, Request)> {
    let dir = app.path().home_dir().ok()?.join("ownmcp-update-drill");
    let request = serde_json::from_slice(&std::fs::read(dir.join("request.json")).ok()?).ok()?;
    Some((dir.join("log"), request))
}

fn read(app: &AppHandle, log: &Path, script: String) {
    let Some(window) = app.get_webview_window(WINDOW) else {
        return;
    };
    let last = Arc::new(Mutex::new(String::new()));
    loop {
        std::thread::sleep(Duration::from_millis(500));
        let visible = window.is_visible().unwrap_or(false);
        let (log, last) = (log.to_owned(), last.clone());
        let _ = window.eval_with_callback(script.clone(), move |page| {
            let line = format!("page {visible} {page}");
            if let Ok(mut last) = last.lock()
                && *last != line
            {
                noted(&log, &line);
                *last = line;
            }
        });
    }
}

pub fn start(app: &AppHandle) {
    let Some((log, Request { from, press })) = request(app) else {
        return;
    };
    if log::set_logger(Box::leak(Box::new(Updater(log.clone())))).is_ok() {
        log::set_max_level(log::LevelFilter::Debug);
    }
    let version = app.package_info().version.to_string();
    noted(&log, &format!("version {version}"));
    let states = log.clone();
    app.state::<Shell>().subscribe(Channel::new(move |state| {
        if let InvokeResponseBody::Json(state) = state {
            noted(&states, &format!("state {state}"));
        }
        Ok(())
    }));
    let press = press.filter(|_| version == from);
    if press.is_some() {
        go_to(app, Place::Settings);
    }
    let script = PAGE.replace("WANTED", &serde_json::to_string(&press).unwrap_or_default());
    let app = app.clone();
    std::thread::spawn(move || read(&app, &log, script));
}
