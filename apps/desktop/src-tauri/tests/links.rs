#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const HISTORY_WINDOW: Duration = Duration::from_secs(10);
const DRAIN: Duration = Duration::from_secs(30);
const BURST: u32 = 220;
const GAP_MS: u64 = 30;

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
        let home = PathBuf::from("/tmp").join(format!("ownmcp-links-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
        let mut child = Command::new(SHELL)
            .env("HOME", &home)
            .env("XDG_DATA_HOME", home.join("data"))
            .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_CACHE_HOME", home.join("cache"))
            .env("OWNMCP_PROBE_MODE", "driver")
            .env("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
            .stdin(Stdio::piped())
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

    fn seen(&self) -> Vec<String> {
        self.lines.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn until(&self, within: Duration, what: &str, done: impl Fn(&[String]) -> bool) {
        let deadline = Instant::now() + within;
        while !done(&self.seen()) {
            assert!(Instant::now() < deadline, "no {what} within {within:?}: {}", summary(&self.seen()));
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn drive(&mut self, step: &str) {
        let input = self.child.stdin.as_mut().unwrap_or_else(|| panic!("the shell has no stdin"));
        writeln!(input, "{step}").unwrap_or_else(|error| panic!("the driver takes no {step}: {error}"));
    }
}

fn numbers(lines: &[String], prefix: &str) -> Vec<u32> {
    lines.iter().filter_map(|line| line.strip_prefix(prefix)?.parse().ok()).collect()
}

fn refusals(lines: &[String]) -> Vec<&String> {
    lines.iter().filter(|line| line.starts_with("refused ")).collect()
}

fn summary(lines: &[String]) -> String {
    let retired = numbers(lines, "retired ");
    let missing: Vec<u32> = (1..=BURST).filter(|number| !retired.contains(number)).collect();
    format!(
        "admitted {}, retired {}, not retired {missing:?}, refusals {:?}, last shown {:?}",
        numbers(lines, "admitted ").len(),
        retired.len(),
        refusals(lines),
        lines.iter().rev().find(|line| line.starts_with("shown "))
    )
}

#[test]
fn a_burst_of_links_past_the_history_limit_is_acknowledged_without_a_refusal_and_shows_the_latest() {
    let mut shell = Shell::start();
    shell.until(COLD_START, "starting view", |lines| {
        lines.iter().any(|line| line == "shown /accounts" || line.starts_with("shown /accounts "))
    });

    let started = Instant::now();
    shell.drive(&format!("burst {BURST} {GAP_MS}"));
    shell.until(HISTORY_WINDOW, "burst", |lines| lines.iter().any(|line| line == "driver 1 dispatched"));
    assert!(started.elapsed() < HISTORY_WINDOW, "the burst of {BURST} links took {:?}", started.elapsed());

    let latest = format!("shown /integration/burst-{BURST:03}");
    shell.until(DRAIN, "acknowledgement of every link", |lines| {
        let retired = numbers(lines, "retired ");
        (1..=BURST).all(|number| retired.contains(&number)) && lines.iter().any(|line| line == &latest)
    });
    let lines = shell.seen();
    assert_eq!(numbers(&lines, "admitted "), (1..=BURST).collect::<Vec<_>>(), "{}", summary(&lines));
    assert!(refusals(&lines).is_empty(), "{}", summary(&lines));
    assert_eq!(lines.iter().rev().find(|line| line.starts_with("shown ")), Some(&latest), "{}", summary(&lines));
}
