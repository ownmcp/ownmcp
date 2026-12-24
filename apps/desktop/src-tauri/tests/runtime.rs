use std::cell::RefCell;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const WAIT: Duration = Duration::from_secs(90);
static ONE_SHELL: Mutex<()> = Mutex::new(());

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

fn home(name: &str) -> PathBuf {
    let base = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
    let home = base.join(format!("ownmcp-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
    home
}

fn command(program: &Path, home: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(program);
    command
        .args(args)
        .env("HOME", home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .stdin(Stdio::null())
        .stdout(Stdio::null());
    command
}

fn start(mut command: Command) -> Shell {
    let mut child = command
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
    let mut child = command(Path::new(SHELL), &home("runtime"), args)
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
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let first = start(command(Path::new(SHELL), &home("runtime"), &["ownmcp://integration/github"]));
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

#[cfg(target_os = "linux")]
fn engine_listing_send_message(home: &Path) -> PathBuf {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::{UnixListener, UnixStream};

    fn answer(stream: UnixStream) -> std::io::Result<()> {
        let mut replies = stream.try_clone()?;
        for line in BufReader::new(stream).lines() {
            let request: serde_json::Value = serde_json::from_str(&line?).unwrap_or_default();
            let reply = match (request["_tag"].as_str(), request["tag"].as_str()) {
                (Some("Ping"), _) => serde_json::json!({ "_tag": "Pong" }),
                (Some("Request"), Some("catalog list")) => {
                    let text = serde_json::json!({ "type": "string" });
                    let tool = serde_json::json!({
                        "name": "send_message",
                        "integration": "linkedin",
                        "description": "Sends a message.",
                        "effect": "write",
                        "input": { "type": "object", "properties": { "conversation": text, "text": text } },
                    });
                    serde_json::json!({ "_tag": "Exit", "requestId": request["id"], "exit": { "_tag": "Success", "value": { "tools": [tool] } } })
                }
                _ => continue,
            };
            writeln!(replies, "{reply}")?;
        }
        Ok(())
    }

    let endpoint = home.join("engine.sock");
    let listener = UnixListener::bind(&endpoint).unwrap_or_else(|error| panic!("the test cannot serve {}: {error}", endpoint.display()));
    std::thread::spawn(move || {
        for stream in listener.incoming().map_while(Result::ok) {
            std::thread::spawn(move || answer(stream));
        }
    });

    let installed = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("runtime-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&installed);
    std::fs::create_dir_all(&installed).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", installed.display()));
    let shell = installed.join("ownmcp");
    std::fs::hard_link(SHELL, &shell).unwrap_or_else(|error| panic!("the test cannot link {}: {error}", shell.display()));
    let engine = installed.join("ownmcp-engine");
    let script = format!("#!/bin/sh\necho 'ready {}'\nwhile read -r line; do echo pong; done\n", endpoint.display());
    std::fs::write(&engine, script)
        .and_then(|()| std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700)))
        .unwrap_or_else(|error| panic!("the test cannot write {}: {error}", engine.display()));
    shell
}

#[cfg(target_os = "linux")]
#[test]
fn a_link_to_a_listed_tool_shows_its_page_and_leaves_its_values_out_of_the_log() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let home = home("values");
    let program = engine_listing_send_message(&home);
    let link = "ownmcp://tool/linkedin/send_message?conversation=c-1&text=lunch-at-noon";
    let mut shell = start(command(&program, &home, &[link]));
    assert_eq!(shell.next_within(COLD_START), "started");
    shell.until_shown(Some("/tool/linkedin/send_message"));
    let _ = shell.child.kill();
    let _ = shell.child.wait();
    let mut seen = shell.seen.take();
    while let Ok(line) = shell.lines.recv_timeout(WAIT) {
        seen.push(line);
    }
    let _ = std::fs::remove_dir_all(program.parent().unwrap_or(&program));
    let _ = std::fs::remove_dir_all(&home);
    let exposed: Vec<&String> = seen
        .iter()
        .filter(|line| ["conversation", "c-1", "lunch-at-noon"].iter().any(|part| line.contains(part)))
        .collect();
    assert!(exposed.is_empty(), "the log holds a value of the link: {exposed:?} in {seen:?}");
}

#[cfg(target_os = "linux")]
struct EndedBus(Option<String>);

#[cfg(target_os = "linux")]
impl EndedBus {
    const ADDRESS: &str = "unix:path=/nonexistent";

    fn xprop(args: &[&str]) -> String {
        let output = Command::new("xprop").arg("-root").args(args).output();
        output.map(|output| String::from_utf8_lossy(&output.stdout).into_owned()).unwrap_or_default()
    }

    fn point_at(address: &str) {
        Self::xprop(&["-f", "AT_SPI_BUS", "8s", "-set", "AT_SPI_BUS", address]);
    }

    fn new() -> EndedBus {
        let before = Self::xprop(&["AT_SPI_BUS"]);
        let before = before.split_once('"').and_then(|(_, rest)| rest.rsplit_once('"'));
        let ended = EndedBus(before.map(|(address, _)| address.to_owned()));
        Self::point_at(Self::ADDRESS);
        assert!(Self::xprop(&["AT_SPI_BUS"]).contains(Self::ADDRESS), "the screen names no ended bus");
        ended
    }
}

#[cfg(target_os = "linux")]
impl Drop for EndedBus {
    fn drop(&mut self) {
        match &self.0 {
            Some(address) => Self::point_at(address),
            None => drop(Self::xprop(&["-remove", "AT_SPI_BUS"])),
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn the_app_keeps_running_when_the_accessibility_bus_refuses_it() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let _ended = EndedBus::new();
    let home = home("refused");
    let mut shell = start(command(Path::new(SHELL), &home, &["ownmcp://integration/github"]));
    assert_eq!(shell.next_within(COLD_START), "started");
    shell.until_shown(None);
    std::thread::sleep(Duration::from_secs(5));
    let ended = shell.child.try_wait().unwrap_or_else(|error| panic!("the shell cannot be awaited: {error}"));
    let _ = std::fs::remove_dir_all(&home);
    assert_eq!(ended, None, "the shell ended: {:?}", shell.seen.borrow());
}
