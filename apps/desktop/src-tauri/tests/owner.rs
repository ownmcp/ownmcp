#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const WAIT: Duration = Duration::from_secs(90);
const START_WINDOW: Duration = Duration::from_secs(10);
const BUS_NAME: &str = "dev.ownmcp.desktop.SingleInstance";
static SESSION_BUS: Mutex<()> = Mutex::new(());

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn home(name: &str) -> PathBuf {
    let home = PathBuf::from("/tmp").join(format!("ownmcp-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
    home
}

fn shell(home: &PathBuf) -> Command {
    let mut command = Command::new(SHELL);
    command
        .env("HOME", home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    command
}

fn lines(pipe: impl Read + Send + 'static) -> Receiver<String> {
    let (sender, lines) = channel();
    std::thread::spawn(move || {
        for line in BufReader::new(pipe).lines().map_while(Result::ok) {
            if sender.send(line).is_err() {
                break;
            }
        }
    });
    lines
}

fn wait_for(lines: &Receiver<String>, within: Duration, wanted: impl Fn(&str) -> bool, what: &str) {
    let deadline = Instant::now() + within;
    while !lines
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .is_ok_and(|line| wanted(&line))
    {
        assert!(Instant::now() < deadline, "{what} did not appear within {within:?}");
    }
}

fn leave(mut child: Child) -> (ExitStatus, String) {
    let deadline = Instant::now() + WAIT;
    let status = loop {
        if let Some(status) = child.try_wait().unwrap_or_else(|error| panic!("the shell cannot be awaited: {error}")) {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("the shell ran longer than {WAIT:?}");
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .map(|mut pipe| pipe.read_to_string(&mut stderr))
        .transpose()
        .unwrap_or_else(|error| panic!("the shell's stderr is unreadable: {error}"));
    (status, stderr)
}

fn tool(program: &str, arguments: &[&str]) -> Command {
    let mut command = Command::new(program);
    command.args(arguments).stdin(Stdio::null()).stderr(Stdio::null());
    command
}

fn owned() -> bool {
    tool(
        "dbus-send",
        &[
            "--session",
            "--print-reply",
            "--dest=org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus.NameHasOwner",
            &format!("string:{BUS_NAME}"),
        ],
    )
    .output()
    .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).contains("boolean true"))
}

#[test]
fn a_second_shell_that_misses_the_session_bus_leaves_without_starting_an_engine() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("owner");
    let mut first = shell(&home).spawn().unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let started = first.stderr.take().map(lines).unwrap_or_else(|| panic!("the shell has no stderr"));
    let first = Running(first);
    wait_for(&started, COLD_START, |line| line == "started", "the first shell's started line");

    let second = shell(&home)
        .env("DBUS_SESSION_BUS_ADDRESS", "disabled:")
        .spawn()
        .unwrap_or_else(|error| panic!("the second shell does not start: {error}"));
    let (status, stderr) = leave(second);

    assert_eq!(status.code(), Some(3), "the second shell ended with {status:?}: {stderr}");
    assert!(
        stderr.lines().any(|line| line.starts_with("OwnerHeld: ")),
        "the second shell named no held owner: {stderr}"
    );
    assert!(!stderr.lines().any(|line| line == "started"), "the second shell started: {stderr}");
    drop(first);
}

fn black_hole() -> (Running, Receiver<String>, Running) {
    let hole = Running(
        tool("dbus-test-tool", &["black-hole", "--session", &format!("--name={BUS_NAME}")])
            .stdout(Stdio::null())
            .spawn()
            .unwrap_or_else(|error| panic!("dbus-test-tool does not start: {error}")),
    );
    let mut monitor = tool("dbus-monitor", &["--session", "interface='org.SingleInstance.DBus'"])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap_or_else(|error| panic!("dbus-monitor does not start: {error}"));
    let seen = monitor.stdout.take().map(lines).unwrap_or_else(|| panic!("dbus-monitor has no stdout"));
    let monitor = Running(monitor);
    let deadline = Instant::now() + WAIT;
    while !owned() {
        assert!(Instant::now() < deadline, "dbus-test-tool did not own {BUS_NAME} within {WAIT:?}");
        std::thread::sleep(Duration::from_millis(100));
    }
    while !seen.try_iter().any(|line| line.contains("member=Ready")) {
        assert!(Instant::now() < deadline, "the bus name and the monitor were not ready within {WAIT:?}");
        let _ = tool(
            "dbus-send",
            &["--session", &format!("--dest={BUS_NAME}"), "/ready", "org.SingleInstance.DBus.Ready"],
        )
        .stdout(Stdio::null())
        .status();
        std::thread::sleep(Duration::from_millis(200));
    }
    (hole, seen, monitor)
}

fn forwarded(stderr: &str) {
    assert!(!stderr.lines().any(|line| line == "started"), "the shell started: {stderr}");
    assert!(
        !stderr.lines().any(|line| line.starts_with("admitted ")),
        "the shell admitted a link it does not own: {stderr}"
    );
}

#[test]
fn a_link_whose_bus_owner_leaves_without_an_answer_names_the_failed_forward() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("forward");
    let (hole, seen, _monitor) = black_hole();

    let second = shell(&home)
        .arg("ownmcp://integration/notion")
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    wait_for(&seen, COLD_START, |line| line.contains("member=ExecuteCallback"), "the forwarded link");
    drop(hole);
    let (status, stderr) = leave(second);

    assert_eq!(status.code(), Some(4), "the shell ended with {status:?}: {stderr}");
    assert!(
        stderr
            .lines()
            .any(|line| line.starts_with("ForwardFailed: failed to forward arguments to the running instance")),
        "the shell named no failed forward: {stderr}"
    );
    forwarded(&stderr);
}

#[test]
fn a_link_whose_bus_owner_never_answers_fails_within_the_start_window() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("silent");
    let (_hole, seen, _monitor) = black_hole();

    let second = shell(&home)
        .arg("ownmcp://integration/notion")
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    wait_for(&seen, COLD_START, |line| line.contains("member=ExecuteCallback"), "the forwarded link");
    let asked = Instant::now();
    let (status, stderr) = leave(second);
    let waited = asked.elapsed();

    assert_eq!(status.code(), Some(4), "the shell ended with {status:?} after {waited:?}: {stderr}");
    assert!(waited < START_WINDOW, "the shell waited {waited:?} for an answer");
    assert!(
        stderr
            .lines()
            .any(|line| line == "ForwardFailed: the running instance did not answer within 5s, the link may not have arrived."),
        "the shell named no unanswered forward: {stderr}"
    );
    forwarded(&stderr);
}
