use std::cell::RefCell;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const WAIT: Duration = Duration::from_secs(90);

struct Shell {
    child: Child,
    lines: Receiver<String>,
    seen: RefCell<Vec<String>>,
}

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Shell {
    fn next(&self) -> String {
        self.next_within(WAIT)
    }

    fn next_within(&self, wait: Duration) -> String {
        let deadline = Instant::now() + wait;
        loop {
            match self.lines.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(line) => {
                    self.seen.borrow_mut().push(line.clone());
                    if line == "started" || line.starts_with("retired ") || line.starts_with("shown ") {
                        return line;
                    }
                }
                Err(RecvTimeoutError::Timeout) => panic!("the shell wrote no line within {wait:?}"),
                Err(RecvTimeoutError::Disconnected) => panic!("the shell ended before its next line"),
            }
        }
    }

    fn until_shown(&self, destination: Option<&str>) -> Vec<String> {
        let mut lines = Vec::new();
        loop {
            let line = self.next();
            let shown = line
                .strip_prefix("shown ")
                .is_some_and(|rest| destination.is_none_or(|destination| rest.starts_with(destination)));
            lines.push(line);
            if shown {
                return lines;
            }
            assert!(lines.len() < 10, "no shown line after {lines:?}");
        }
    }
}

fn home() -> PathBuf {
    let base = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
    let home = base.join(format!("ownmcp-runtime-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
    home
}

fn command(args: &[&str]) -> Command {
    let home = home();
    let mut command = Command::new(SHELL);
    command
        .args(args)
        .env("HOME", &home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .stdin(Stdio::null())
        .stdout(Stdio::null());
    command
}

fn start(args: &[&str]) -> Shell {
    let mut child = command(args)
        .stderr(Stdio::piped())
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let stderr = child.stderr.take().unwrap_or_else(|| panic!("the shell has no stderr"));
    let (sender, lines) = channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if sender.send(line).is_err() {
                break;
            }
        }
    });
    Shell {
        child,
        lines,
        seen: RefCell::new(Vec::new()),
    }
}

fn second(args: &[&str]) -> ExitStatus {
    let mut child = command(args)
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|error| panic!("the second instance does not start: {error}"));
    let deadline = Instant::now() + WAIT;
    loop {
        if let Some(status) = child
            .try_wait()
            .unwrap_or_else(|error| panic!("the second instance cannot be awaited: {error}"))
        {
            return status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("the second instance ran longer than {WAIT:?}");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn retired(lines: &[String]) -> Vec<&str> {
    lines.iter().filter_map(|line| line.strip_prefix("retired ")).collect()
}

#[test]
fn links_reach_the_first_instance_once_and_in_order_and_the_window_shows_only_what_rendered() {
    let first = start(&["ownmcp://integration/github"]);
    assert_eq!(first.next_within(COLD_START), "started");
    assert!(second(&["ownmcp://integration/linear"]).success());
    assert_eq!(first.until_shown(None), ["retired 1", "retired 2", "shown /integration/linear"]);
    assert!(second(&["ownmcp://tool/github/search?tag=a&tag=b"]).success());
    assert_eq!(
        first.until_shown(None),
        ["retired 3", "shown /integration/linear"],
        "a tool outside the device catalog changed the view"
    );
    assert!(second(&["ownmcp://integration/github?x=%GG"]).success());
    assert_eq!(
        first.until_shown(None),
        ["retired 4", "shown /integration/linear"],
        "a link with a query it cannot decode changed the view"
    );
    assert!(second(&["ownmcp://integration/%GG/../github"]).success());
    assert_eq!(
        first.until_shown(None),
        ["retired 5", "shown /integration/linear"],
        "a link with a path it cannot decode changed the view"
    );
    assert!(second(&[r"ownmcp://integration/%GG\..\github"]).success());
    assert_eq!(
        first.until_shown(None),
        ["retired 6", "shown /integration/linear"],
        "a link with backslashes around a path it cannot decode changed the view"
    );
    assert!(second(&["ownmcp://tool/github/search?query=ownmcp", "ownmcp://integration/notion"]).success());
    assert_eq!(retired(&first.until_shown(Some("/integration/notion"))), ["7", "8"]);
    assert!(second(&["ownmcp://integration/a%0Ashown%20forged"]).success());
    assert_eq!(
        first.until_shown(None),
        ["retired 9", "shown /integration/a%0Ashown%20forged"],
        "a decoded line break in a link split the log line"
    );
    let seen = first.seen.borrow();
    let admitted: Vec<&str> = seen.iter().filter_map(|line| line.strip_prefix("admitted ")).collect();
    assert_eq!(
        admitted,
        ["1", "2", "3", "4", "5", "6", "7", "8", "9"],
        "the queue admitted other numbers: {seen:?}"
    );
    let early: Vec<&String> = seen
        .iter()
        .enumerate()
        .filter(|(index, line)| {
            line.starts_with("retired ") && {
                let before = &seen[..*index];
                before.iter().filter(|line| line.starts_with("admitted ")).count() <= before.iter().filter(|line| line.starts_with("retired ")).count()
            }
        })
        .map(|(_, line)| line)
        .collect();
    assert!(early.is_empty(), "links were retired before the queue admitted them: {early:?} in {seen:?}");
    let exposed: Vec<&String> = seen
        .iter()
        .filter(|line| ["ownmcp://", "tag=", "query="].iter().any(|part| line.contains(part)))
        .collect();
    assert!(exposed.is_empty(), "the log holds a link or an input value: {exposed:?}");
}
