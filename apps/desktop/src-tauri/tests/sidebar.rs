#![cfg(any(target_os = "linux", target_os = "macos"))]

use serde::Deserialize;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const SIDEBAR_WIDTH: u32 = 256;
const REPORT: &str = "shown probe first-paint ";

#[derive(Debug, Deserialize, PartialEq)]
struct FirstPaint {
    viewport: u32,
    mode: String,
    width: u32,
}

struct Shell {
    child: Child,
    home: PathBuf,
    lines: Arc<Mutex<Vec<String>>>,
}

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

impl Shell {
    fn start() -> Shell {
        let home = std::env::temp_dir().join(format!("ownmcp-sidebar-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
        let mut child = Command::new(SHELL)
            .env("HOME", &home)
            .env("XDG_DATA_HOME", home.join("data"))
            .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_CACHE_HOME", home.join("cache"))
            .env("OWNMCP_PROBE_MODE", "first-paint")
            .env("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
        let stderr = child.stderr.take().unwrap_or_else(|| panic!("the shell has no stderr"));
        let lines = Arc::new(Mutex::new(Vec::new()));
        let written = Arc::clone(&lines);
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                written.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(line);
            }
        });
        Shell { child, home, lines }
    }

    fn first_paint(&self) -> FirstPaint {
        let deadline = Instant::now() + COLD_START;
        loop {
            let lines = self.lines.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
            if let Some(report) = lines.iter().find_map(|line| line.strip_prefix(REPORT)) {
                return serde_json::from_str(report).unwrap_or_else(|error| panic!("the first-paint report {report} does not parse: {error}"));
            }
            assert!(Instant::now() < deadline, "no first-paint report within {COLD_START:?}: {lines:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

#[test]
fn the_first_visible_frame_of_a_wide_window_shows_the_sidebar_docked_at_its_full_width() {
    let shell = Shell::start();
    let painted = shell.first_paint();
    assert!(painted.viewport >= 768, "the window opened narrow: {painted:?}");
    assert_eq!((painted.mode.as_str(), painted.width), ("docked", SIDEBAR_WIDTH), "{painted:?}");
}
