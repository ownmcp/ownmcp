#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

mod home;

use home::{Home, home};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const WAIT: Duration = Duration::from_secs(90);
const START_WINDOW: Duration = Duration::from_secs(10);
const BUS_NAME: &str = "dev.ownmcp.desktop.SingleInstance";
const ENGINE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../engine/dist/ownmcp-engine");
static SESSION_BUS: Mutex<()> = Mutex::new(());

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn shell(home: &Home) -> Command {
    shell_at(Path::new(SHELL), home.path())
}

fn shell_at(program: &Path, home: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .env("HOME", home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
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
    let first = home.shell(first);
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

fn read_only_home(name: &str) -> Home {
    use std::os::unix::fs::PermissionsExt;
    let home = home(name);
    std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(0o555))
        .unwrap_or_else(|error| panic!("the test cannot close {}: {error}", home.path().display()));
    home
}

fn cannot_save(home: &Home) -> String {
    format!(
        "OwnMCP cannot start: OwnMCP cannot save files in {}. Allow writing to the folder or make space on your device, then open OwnMCP again.",
        home.path().join("data/dev.ownmcp.desktop").display()
    )
}

#[test]
fn a_background_start_in_a_read_only_home_leaves_one_line_and_exit_code_1() {
    let home = read_only_home("read-only");
    let refused = shell(&home)
        .arg("--background")
        .env("DBUS_SESSION_BUS_ADDRESS", "disabled:")
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let (status, stderr) = leave(refused);

    assert_eq!((status.code(), stderr.trim_end()), (Some(1), cannot_save(&home).as_str()));
}

fn windows() -> String {
    let listed = tool("xwininfo", &["-root", "-tree"])
        .output()
        .unwrap_or_else(|error| panic!("xwininfo does not start: {error}"));
    String::from_utf8_lossy(&listed.stdout).into_owned()
}

fn message_boxes() -> usize {
    windows().matches("\"OwnMCP cannot start\"").count()
}

fn has_a_message_box() -> bool {
    message_boxes() > 0
}

fn shows_a_message_box() {
    let deadline = Instant::now() + WAIT;
    while !has_a_message_box() {
        assert!(Instant::now() < deadline, "no message box within {WAIT:?}: {}", windows());
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn close_the_message_box() {
    let _ = tool(
        "xdotool",
        &["search", "--onlyvisible", "--name", "^OwnMCP cannot start$", "windowfocus", "key", "Escape"],
    )
    .stdout(Stdio::null())
    .status();
}

fn shows_one_message_box_and_no_engine_until_it_is_closed(home: &Home) {
    shows_a_message_box();
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!((message_boxes(), engines(home)), (1, Vec::new()), "message boxes and engines: {}", windows());
    let deadline = Instant::now() + WAIT;
    while has_a_message_box() {
        close_the_message_box();
        assert!(Instant::now() < deadline, "the message box stayed open for {WAIT:?}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn a_start_by_hand_in_a_read_only_home_ends_with_exit_code_1_and_leaves_one_message_box() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = read_only_home("message-box");
    let refused = shell(&home).spawn().unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let (status, stderr) = leave(refused);

    assert_eq!((status.code(), stderr.trim_end()), (Some(1), cannot_save(&home).as_str()));
    assert!(!owned(), "the message box owns {BUS_NAME}");
    shows_one_message_box_and_no_engine_until_it_is_closed(&home);
}

#[test]
fn a_click_beside_the_message_of_a_failed_start_opens_the_only_app() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("beside-message");
    let closed = read_only_home("beside-message-closed");
    let refused = shell(&home)
        .env("XDG_RUNTIME_DIR", closed.path())
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    shows_a_message_box();

    let mut click = shell(&home);
    click.arg("ownmcp://settings");
    let (clicked, seen) = launched(click);
    assert!(started(&seen, COLD_START), "the click beside the message box opened no app");
    let (status, stderr) = leave(refused);
    assert_eq!(status.code(), Some(1), "the failed start ended with {status:?}: {stderr}");
    owner_of(&home, &clicked.0, &[], Overlap::Retiring);
    drop(clicked);
    let deadline = Instant::now() + WAIT;
    while programs(&home) != [format!("{SHELL} --tell")] {
        assert!(Instant::now() < deadline, "beside the message box {:?} still run", programs(&home));
        std::thread::sleep(Duration::from_millis(100));
    }
    shows_one_message_box_and_no_engine_until_it_is_closed(&home);
}

#[test]
fn a_start_whose_tray_icon_cannot_be_saved_leaves_one_line_and_exit_code_1() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("tray-refused");
    let closed = read_only_home("tray-closed");
    let refused = shell(&home)
        .arg("--background")
        .env("XDG_RUNTIME_DIR", closed.path())
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let (status, stderr) = leave(refused);

    assert_eq!(status.code(), Some(1), "the shell ended with {status:?}: {stderr}");
    let refusals = stderr.lines().filter(|line| line.starts_with("OwnMCP cannot start: ")).collect::<Vec<_>>();
    assert!(
        matches!(refusals.as_slice(), [line] if line.ends_with(". Restart your device, then open OwnMCP again.")),
        "the shell named no failed start: {stderr}"
    );
}

#[test]
fn a_start_without_a_display_leaves_one_line_and_exit_code_1() {
    let home = home("no-display");
    let refused = shell(&home)
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let (status, stderr) = leave(refused);

    assert_eq!(
        (status.code(), stderr.trim_end()),
        (
            Some(1),
            "OwnMCP cannot start: OwnMCP needs a desktop to show its window. Sign in to your desktop, then open OwnMCP again."
        )
    );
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
fn a_link_whose_bus_owner_leaves_without_an_answer_opens_in_a_new_app() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("taken-over");
    let (hole, seen, _monitor) = black_hole();

    let mut second = shell(&home)
        .env("SNAP", "/snap/code/1")
        .env_remove("DBUS_SYSTEM_BUS_ADDRESS")
        .arg("ownmcp://integration/notion")
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let said = second.stderr.take().map(lines).unwrap_or_else(|| panic!("the shell has no stderr"));
    let second = home.shell(second);
    wait_for(&seen, COLD_START, |line| line.contains("member=ExecuteCallback"), "the forwarded link");
    drop(hole);

    wait_for(&said, WAIT, |line| line == "admitted 1", "the link in the new app");
    wait_for(&said, COLD_START, |line| line.starts_with("shown "), "the page of the new app");
    assert!(!has_a_message_box(), "the start that became the app also showed a message box");
    let started_with = std::fs::read(format!("/proc/{}/environ", second.child.id())).unwrap_or_default();
    let started_with = String::from_utf8_lossy(&started_with);
    assert!(started_with.contains("OWNMCP_STARTED_AGAIN=1"), "the start did not become the app");
    assert!(
        started_with.split('\0').any(|variable| variable == "SNAP=/snap/code/1") && !started_with.contains("DBUS_SYSTEM_BUS_ADDRESS="),
        "the new app did not start with the variables of the user"
    );
    let deadline = Instant::now() + WAIT;
    while engines(&home).is_empty() {
        assert!(Instant::now() < deadline, "the new app started no engine within {WAIT:?}");
        std::thread::sleep(Duration::from_millis(100));
    }
    for (engine, _) in engines(&home) {
        let variables = std::fs::read(format!("/proc/{engine}/environ")).unwrap_or_default();
        assert!(
            !String::from_utf8_lossy(&variables).contains("OWNMCP_STARTED_AGAIN"),
            "the engine would tell the next app that it started again"
        );
    }
    drop(second);
}

#[test]
fn a_link_whose_bus_owner_leaves_a_second_time_names_the_failed_forward() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("forward");
    let (hole, seen, _monitor) = black_hole();

    let second = shell(&home)
        .env("OWNMCP_STARTED_AGAIN", "1")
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
    shows_one_message_box_and_no_engine_until_it_is_closed(&home);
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
    shows_one_message_box_and_no_engine_until_it_is_closed(&home);
}

#[test]
fn a_background_start_that_gets_no_answer_shows_no_message_box() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("silent-background");
    let (_hole, _seen, _monitor) = black_hole();

    let second = shell(&home)
        .arg("--background")
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let (status, stderr) = leave(second);

    assert_eq!(status.code(), Some(4), "the shell ended with {status:?}: {stderr}");
    let settle = Instant::now() + Duration::from_secs(3);
    while Instant::now() < settle {
        assert!(!has_a_message_box(), "a background start showed a message box");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn engines(home: &Home) -> Vec<(u32, u32)> {
    let data = format!("XDG_DATA_HOME={}", home.path().join("data").display());
    let fields = |path: PathBuf| std::fs::read(path).map(|bytes| bytes.split(|byte| *byte == 0).map(<[u8]>::to_vec).collect::<Vec<_>>());
    std::fs::read_dir("/proc")
        .unwrap_or_else(|error| panic!("/proc is unreadable: {error}"))
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let pid = entry.file_name().to_str()?.parse::<u32>().ok()?;
            let supervised = fields(entry.path().join("cmdline")).ok()?.iter().any(|argument| argument == b"--supervised");
            let ours = fields(entry.path().join("environ")).ok()?.iter().any(|variable| variable == data.as_bytes());
            let stat = std::fs::read_to_string(entry.path().join("stat")).ok()?;
            let parent = stat.rsplit_once(") ")?.1.split(' ').nth(1)?.parse::<u32>().ok()?;
            (supervised && ours).then_some((pid, parent))
        })
        .collect()
}

fn programs(home: &Home) -> Vec<String> {
    let data = format!("XDG_DATA_HOME={}", home.path().join("data").display());
    std::fs::read_dir("/proc")
        .unwrap_or_else(|error| panic!("/proc is unreadable: {error}"))
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let environment = std::fs::read(entry.path().join("environ")).ok()?;
            let command = std::fs::read(entry.path().join("cmdline")).ok()?;
            let ours = environment.split(|byte| *byte == 0).any(|variable| variable == data.as_bytes());
            (ours && !command.is_empty()).then(|| String::from_utf8_lossy(&command).trim_end_matches('\0').replace('\0', " "))
        })
        .collect()
}

fn listening_endpoints() -> Vec<u64> {
    std::fs::read_to_string("/proc/net/unix")
        .unwrap_or_else(|error| panic!("/proc/net/unix is unreadable: {error}"))
        .lines()
        .skip(1)
        .filter_map(|line| {
            let columns = line.split_whitespace().collect::<Vec<_>>();
            let flags = u32::from_str_radix(columns.get(3)?, 16).ok()?;
            let endpoint = columns.get(7)?.rsplit_once('/')?.0.ends_with("/dev.ownmcp.desktop");
            (endpoint && flags & 0x0001_0000 != 0).then(|| columns.get(6)?.parse().ok()).flatten()
        })
        .collect()
}

fn serves(engine: u32) -> bool {
    let sockets = std::fs::read_dir(format!("/proc/{engine}/fd"))
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .filter_map(|entry| std::fs::read_link(entry.path()).ok())
                .filter_map(|target| target.to_str()?.strip_prefix("socket:[")?.strip_suffix(']')?.parse::<u64>().ok())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    listening_endpoints().iter().filter(|inode| sockets.contains(inode)).count() == 1
}

fn answering(home: &Home) -> bool {
    let home = home.path();
    Command::new(ENGINE)
        .arg("doctor")
        .env("HOME", home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[derive(Clone, Copy, PartialEq)]
enum Overlap {
    Refused,
    Retiring,
}

fn owner_of(home: &Home, owner: &Child, rivals: &[u32], overlap: Overlap) -> u32 {
    let deadline = Instant::now() + WAIT;
    loop {
        let found = engines(home);
        assert!(
            !found.iter().any(|(_, parent)| rivals.contains(parent)),
            "an engine of another shell {rivals:?}: {found:?}"
        );
        assert!(overlap == Overlap::Retiring || found.len() <= 1, "two engines at once: {found:?}");
        if let [(engine, parent)] = found.as_slice()
            && *parent == owner.id()
            && serves(*engine)
            && answering(home)
        {
            std::thread::sleep(Duration::from_secs(2));
            let again = engines(home);
            assert_eq!(again, found, "the engines changed while settling");
            assert!(serves(*engine) && answering(home), "engine {engine} stopped answering while settling");
            return *engine;
        }
        assert!(
            Instant::now() < deadline,
            "no single answering engine of shell {} within {WAIT:?}: {found:?}",
            owner.id()
        );
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn launched(mut command: Command) -> (Running, Receiver<String>) {
    let mut shell = Running(command.spawn().unwrap_or_else(|error| panic!("a shell does not start: {error}")));
    let lines = shell.0.stderr.take().map(lines).unwrap_or_else(|| panic!("the shell has no stderr"));
    (shell, lines)
}

fn started(lines: &Receiver<String>, within: Duration) -> bool {
    let deadline = Instant::now() + within;
    loop {
        match lines.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(line) if line == "started" => return true,
            Ok(_) => {}
            Err(_) => return false,
        }
    }
}

fn rest(lines: &Receiver<String>) -> Vec<String> {
    let deadline = Instant::now() + WAIT;
    let mut rest = Vec::new();
    loop {
        match lines.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(line) => rest.push(line),
            Err(RecvTimeoutError::Disconnected) => return rest,
            Err(RecvTimeoutError::Timeout) => panic!("the stderr of an ended shell stayed open for {WAIT:?}"),
        }
    }
}

#[test]
fn shells_started_together_leave_one_owner_with_one_answering_engine() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    for (round, bus) in [Some("disabled:"), None, Some("disabled:"), None, Some("disabled:"), None]
        .into_iter()
        .enumerate()
    {
        let home = home(&format!("together-{round}"));
        let launch = || {
            let mut command = shell(&home);
            if let Some(address) = bus {
                command.env("DBUS_SESSION_BUS_ADDRESS", address);
            }
            launched(command)
        };
        let mut shells = [launch(), launch()];
        let mut seen = Vec::new();
        let deadline = Instant::now() + COLD_START;
        let ended = loop {
            let sample = engines(&home);
            assert!(sample.len() <= 1, "round {round}: two engines at once: {sample:?}");
            seen.extend(sample);
            let ended = shells
                .iter_mut()
                .map(|(shell, _)| shell.0.try_wait().unwrap_or_else(|error| panic!("a shell cannot be awaited: {error}")))
                .collect::<Vec<_>>();
            if ended.iter().any(Option::is_some) {
                break ended;
            }
            assert!(Instant::now() < deadline, "round {round}: neither shell ended within {COLD_START:?}");
            std::thread::sleep(Duration::from_millis(50));
        };
        let (status, loser) = match ended.as_slice() {
            [None, Some(status)] => (status, 1),
            [Some(status), None] => (status, 0),
            _ => panic!("round {round}: both shells ended: {ended:?}"),
        };
        let expected = if bus.is_some() { Some(3) } else { Some(0) };
        assert_eq!(status.code(), expected, "round {round}: the later shell ended with {status:?}");
        let said = rest(&shells[loser].1);
        assert!(!said.iter().any(|line| line == "started"), "round {round}: the later shell started: {said:?}");
        assert_eq!(
            said.iter().any(|line| line.starts_with("OwnerHeld: ")),
            bus.is_some(),
            "round {round}: the later shell said {said:?}"
        );
        let (owner, lines) = &shells[1 - loser];
        assert!(started(lines, WAIT), "round {round}: the remaining shell wrote no started line");
        let engine = owner_of(&home, &owner.0, &[shells[loser].0.0.id()], Overlap::Refused);
        let last = engines(&home);
        assert_eq!(last, [(engine, owner.0.id())], "round {round}: the engines changed after they settled");
        seen.extend(last);
        assert!(
            seen.iter().all(|(_, parent)| *parent == owner.0.id()),
            "round {round}: an engine of the later shell appeared: {seen:?}"
        );
    }
}

#[test]
fn a_launch_after_the_owner_was_killed_owns_one_answering_engine() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("successor");
    let (mut first, lines_of_first) = launched(shell(&home));
    assert!(started(&lines_of_first, COLD_START), "the first shell wrote no started line");
    let before = owner_of(&home, &first.0, &[], Overlap::Retiring);
    first.0.kill().unwrap_or_else(|error| panic!("the first shell cannot be killed: {error}"));
    first.0.wait().unwrap_or_else(|error| panic!("the first shell cannot be awaited: {error}"));

    let (mut successor, lines_of_successor) = launched(shell(&home));
    assert!(started(&lines_of_successor, COLD_START), "the next shell wrote no started line");
    let mut seen = Vec::new();
    assert!(
        gather(&lines_of_successor, &mut seen, WAIT, |seen| seen.iter().any(|line| line.starts_with("shown /"))),
        "the next shell showed no page: {seen:?}"
    );
    let after = owner_of(&home, &successor.0, &[], Overlap::Retiring);

    assert_ne!(after, before, "the engine of the killed shell still answers");
    let ended = successor
        .0
        .try_wait()
        .unwrap_or_else(|error| panic!("the next shell cannot be awaited: {error}"));
    assert_eq!(ended, None, "the next shell ended");
}

fn private_bus() -> (Running, String) {
    let mut daemon = Running(
        tool("dbus-daemon", &["--session", "--nofork", "--print-address=1"])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap_or_else(|error| panic!("dbus-daemon does not start: {error}")),
    );
    let address = daemon
        .0
        .stdout
        .take()
        .map(lines)
        .unwrap_or_else(|| panic!("dbus-daemon has no stdout"))
        .recv_timeout(WAIT)
        .unwrap_or_else(|error| panic!("dbus-daemon printed no address: {error}"));
    (daemon, address)
}

fn real_time_requests(address: &str) -> Receiver<String> {
    let bus = zbus::blocking::connection::Builder::address(address)
        .and_then(|builder| builder.name("org.freedesktop.RealtimeKit1"))
        .and_then(|builder| builder.name("org.freedesktop.portal.Desktop"))
        .and_then(zbus::blocking::connection::Builder::build)
        .unwrap_or_else(|error| panic!("the test owns no RealtimeKit name: {error}"));
    let (asked, requests) = channel();
    std::thread::spawn(move || {
        for message in zbus::blocking::MessageIterator::from(&bus).flatten() {
            if let Ok((service, property)) = message.body().deserialize::<(String, String)>()
                && property == "RTTimeUSecMax"
            {
                let _ = asked.send(service);
            }
            if message.message_type() == zbus::message::Type::MethodCall {
                let _ = bus.reply_error(&message.header(), "org.freedesktop.DBus.Error.UnknownMethod", &"");
            }
        }
    });
    requests
}

fn ask_for_the_real_time_limit(address: &str, service: &str) {
    let answer = zbus::blocking::connection::Builder::address(address)
        .and_then(zbus::blocking::connection::Builder::build)
        .unwrap_or_else(|error| panic!("the test reaches no bus: {error}"))
        .call_method(
            Some("org.freedesktop.RealtimeKit1"),
            "/org/freedesktop/RealtimeKit1",
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &(service, "RTTimeUSecMax"),
        );
    assert!(
        matches!(&answer, Err(zbus::Error::MethodError(name, ..)) if name.as_str().ends_with(".UnknownMethod")),
        "the RealtimeKit of the test answered {answer:?}"
    );
}

#[test]
fn the_webview_asks_for_no_real_time_thread_also_when_a_snap_starts_the_app() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("real-time");
    let (_daemon, address) = private_bus();
    let requests = real_time_requests(&address);
    let mut launch = shell(&home);
    launch.env("DBUS_SYSTEM_BUS_ADDRESS", &address).env("DBUS_SESSION_BUS_ADDRESS", &address).envs([
        ("SNAP", "/snap/code/1"),
        ("SNAP_NAME", "code"),
        ("SNAP_REVISION", "1"),
    ]);
    let (_shell, lines_of_shell) = launched(launch);
    wait_for(&lines_of_shell, COLD_START, |line| line.starts_with("shown /"), "the first view");
    ask_for_the_real_time_limit(&address, "the test");
    assert_eq!(requests.try_iter().collect::<Vec<_>>(), ["the test"]);
}

#[test]
fn losing_the_owners_session_bus_ends_it_and_leaves_one_owner_after_it() {
    use std::os::unix::process::ExitStatusExt;

    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("bus-lost");
    let (daemon, address) = private_bus();
    let on_bus = |bus: Option<&str>| {
        let mut launch = shell(&home);
        if let Some(address) = bus {
            launch.env("DBUS_SESSION_BUS_ADDRESS", address);
        }
        launch
    };
    let (mut first, lines_of_first) = launched(on_bus(Some(&address)));
    assert!(started(&lines_of_first, COLD_START), "the first shell wrote no started line");
    let before = owner_of(&home, &first.0, &[], Overlap::Retiring);
    drop(daemon);
    let deadline = Instant::now() + WAIT;
    let status = loop {
        if let Some(status) = first.0.try_wait().unwrap_or_else(|error| panic!("the shell cannot be awaited: {error}")) {
            break status;
        }
        assert!(Instant::now() < deadline, "the first shell still ran {WAIT:?} after its bus left");
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(status.signal(), Some(15), "the first shell ended with {status:?} after its bus left");

    let (next, lines_of_next) = launched(on_bus(Some(&address)));
    assert!(started(&lines_of_next, COLD_START), "the next shell wrote no started line");
    let after = owner_of(&home, &next.0, &[], Overlap::Retiring);
    assert_ne!(after, before, "the engine of the ended shell still answers");

    let mut others = Vec::new();
    for bus in [Some(address.as_str()), None] {
        let other = on_bus(bus).spawn().unwrap_or_else(|error| panic!("another shell does not start: {error}"));
        others.push(other.id());
        let (status, stderr) = leave(other);
        assert_eq!(status.code(), Some(3), "the shell on bus {bus:?} ended with {status:?}: {stderr}");
        assert!(!stderr.lines().any(|line| line == "started"), "the shell on bus {bus:?} started: {stderr}");
    }
    assert_eq!(
        owner_of(&home, &next.0, &others, Overlap::Retiring),
        after,
        "the engine changed after more launches"
    );
}

fn gather(lines: &Receiver<String>, seen: &mut Vec<String>, within: Duration, found: impl Fn(&[String]) -> bool) -> bool {
    let deadline = Instant::now() + within;
    while !found(seen) {
        match lines.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(line) => seen.push(line),
            Err(_) => return false,
        }
    }
    true
}

#[test]
fn a_background_start_stays_hidden_until_a_plain_launch_opens_it() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("background");
    let mut first = home.shell(
        shell(&home)
            .arg("--background")
            .spawn()
            .unwrap_or_else(|error| panic!("the shell does not start: {error}")),
    );
    let lines_of_first = first.child.stderr.take().map(lines).unwrap_or_else(|| panic!("the shell has no stderr"));
    let mut seen = Vec::new();
    let shown = |seen: &[String]| seen.iter().any(|line| line.starts_with("shown /"));
    assert!(
        gather(&lines_of_first, &mut seen, COLD_START, shown),
        "the background shell reported no view: {seen:?}"
    );
    assert_eq!(
        seen.iter().find(|line| line.starts_with("shown /")).map(String::as_str),
        Some("shown /accounts"),
        "the window was visible at the first view report: {seen:?}"
    );

    let (status, stderr) = leave(
        shell(&home)
            .arg("--background")
            .spawn()
            .unwrap_or_else(|error| panic!("the second shell does not start: {error}")),
    );
    assert!(status.success(), "the second background launch ended with {status:?}: {stderr}");
    let opened = |seen: &[String]| seen.iter().any(|line| line == "window visible");
    assert!(
        !gather(&lines_of_first, &mut seen, Duration::from_secs(4), opened),
        "a background start showed the window: {seen:?}"
    );
    assert!(
        seen.iter().any(|line| line == "window hidden"),
        "the background shell never hid its window: {seen:?}"
    );

    let (status, stderr) = leave(shell(&home).spawn().unwrap_or_else(|error| panic!("the third shell does not start: {error}")));
    assert!(status.success(), "the plain launch ended with {status:?}: {stderr}");
    assert!(
        gather(&lines_of_first, &mut seen, WAIT, opened),
        "a plain launch did not show the window: {seen:?}"
    );
}

struct WaitingEngine(Home);

impl Drop for WaitingEngine {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0.path().join("ownmcp"));
    }
}

impl WaitingEngine {
    fn beside_a_shell(name: &str) -> WaitingEngine {
        use std::os::unix::fs::PermissionsExt;
        let waiting = WaitingEngine(home(name));
        let engine = waiting.0.path().join("ownmcp-engine");
        let script = format!("#!/bin/sh\nwhile [ ! -e \"$HOME/ready\" ]; do [ -e \"$HOME/ownmcp\" ] || exit 1; sleep 0.1; done\nexec '{ENGINE}' \"$@\"\n");
        std::fs::copy(SHELL, waiting.0.path().join("ownmcp"))
            .and_then(|_| std::fs::write(&engine, script))
            .and_then(|()| std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o755)))
            .unwrap_or_else(|error| panic!("the test cannot place a shell in {}: {error}", waiting.0.path().display()));
        waiting
    }

    fn shell(&self, argument: &str) -> (Running, Receiver<String>) {
        let mut launch = shell_at(&self.0.path().join("ownmcp"), self.0.path());
        launch.arg(argument);
        launched(launch)
    }

    fn release(&self) {
        std::fs::write(self.0.path().join("ready"), "").unwrap_or_else(|error| panic!("the test cannot release the engine: {error}"));
    }
}

const LINK_WITHIN: Duration = Duration::from_secs(3);

fn visible(seen: &[String]) -> bool {
    seen.iter().any(|line| line == "window visible")
}

fn reports(seen: &[String]) -> Vec<&str> {
    seen.iter()
        .map(String::as_str)
        .filter(|line| line.starts_with("shown ") || line.starts_with("retired "))
        .collect()
}

#[test]
fn a_cold_link_shows_the_window_after_3_seconds_of_a_waiting_engine_and_opens_its_target_once_the_engine_runs() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    for (link, target) in [
        ("ownmcp://tool/linkedin/search_people", None),
        ("ownmcp://assistant/claude-desktop", Some("shown /assistant/claude-desktop")),
    ] {
        let engine = WaitingEngine::beside_a_shell("waiting-link");
        let (_shell, lines) = engine.shell(link);
        let mut seen = Vec::new();
        assert!(
            gather(&lines, &mut seen, COLD_START, |seen| seen.iter().any(|line| line == "started")),
            "the shell wrote no started line for {link}: {seen:?}"
        );
        let started = Instant::now();
        assert!(
            gather(&lines, &mut seen, WAIT, visible),
            "no window for {link} while the engine waits: {seen:?}"
        );
        let waited = started.elapsed();
        assert!(
            waited > LINK_WITHIN - Duration::from_secs(1),
            "the window for {link} came {waited:?} after the start: {seen:?}"
        );
        assert_eq!(reports(&seen), Vec::<&str>::new(), "{link} was reported before the engine ran");
        let Some(target) = target else { continue };
        engine.release();
        assert!(
            gather(&lines, &mut seen, WAIT, |seen| seen.iter().any(|line| line.starts_with("shown "))),
            "{link} never opened its target: {seen:?}"
        );
        assert_eq!(reports(&seen), ["retired 1", target]);
    }
}

#[test]
fn a_newer_link_that_needs_no_engine_passes_a_waiting_tool_link_and_retires_both_once() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let engine = WaitingEngine::beside_a_shell("passed-link");
    let (_shell, lines) = engine.shell("ownmcp://tool/linkedin/search_people");
    let mut seen = Vec::new();
    assert!(gather(&lines, &mut seen, COLD_START, visible), "no window while the engine waits: {seen:?}");
    let (status, stderr) = leave(
        shell(&engine.0)
            .arg("ownmcp://settings")
            .spawn()
            .unwrap_or_else(|error| panic!("the second shell does not start: {error}")),
    );
    assert!(status.success(), "the launch with a newer link ended with {status:?}: {stderr}");
    assert!(
        gather(&lines, &mut seen, START_WINDOW, |seen| seen.iter().any(|line| line.starts_with("shown "))),
        "the newer link waited for the engine: {seen:?}"
    );
    assert_eq!(reports(&seen), ["retired 1", "retired 2", "shown /settings"]);
}

fn openbox() -> Running {
    let manager = Running(
        tool("openbox", &[])
            .stdout(Stdio::null())
            .spawn()
            .unwrap_or_else(|error| panic!("openbox does not start: {error}")),
    );
    let deadline = Instant::now() + WAIT;
    while !tool("xprop", &["-root", "_NET_SUPPORTING_WM_CHECK"])
        .output()
        .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).contains("window id"))
    {
        assert!(Instant::now() < deadline, "openbox does not manage the display within {WAIT:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
    manager
}

#[test]
fn a_window_closed_while_its_link_waits_stays_closed_when_the_link_opens() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let _manager = openbox();
    let engine = WaitingEngine::beside_a_shell("closed-window");
    let (shell, lines) = engine.shell("ownmcp://assistant/claude-desktop");
    let mut seen = Vec::new();
    assert!(gather(&lines, &mut seen, COLD_START, visible), "no window while the engine waits: {seen:?}");
    let pid = shell.0.id().to_string();
    let activate = [
        "search",
        "--all",
        "--onlyvisible",
        "--pid",
        &pid,
        "--name",
        "^OwnMCP$",
        "windowactivate",
        "--sync",
    ];
    let hidden = |seen: &[String]| seen.iter().any(|line| line == "window hidden");
    let deadline = Instant::now() + WAIT;
    let mut failed = None;
    seen.clear();
    while !hidden(&seen) {
        assert!(
            Instant::now() < deadline,
            "the window did not close within {WAIT:?}, the last failed step is {failed:?}: {seen:?}"
        );
        for step in [&activate[..], &["key", "alt+F4"]] {
            let done = tool("xdotool", step).stdout(Stdio::null()).status();
            if !done.as_ref().is_ok_and(ExitStatus::success) {
                failed = Some(format!("xdotool {step:?} with {done:?}"));
            }
        }
        gather(&lines, &mut seen, Duration::from_secs(1), hidden);
    }
    engine.release();
    assert!(
        gather(&lines, &mut seen, WAIT, |seen| seen.iter().any(|line| line.starts_with("shown "))),
        "the link never opened its target: {seen:?}"
    );
    assert_eq!(reports(&seen), ["retired 1", "shown /assistant/claude-desktop"]);
    assert!(!visible(&seen), "the link opened the closed window again: {seen:?}");
}

#[test]
fn a_background_start_with_a_waiting_engine_stays_hidden_until_3_seconds_after_a_link() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let engine = WaitingEngine::beside_a_shell("waiting-background");
    let (_shell, lines) = engine.shell("--background");
    let mut seen = Vec::new();
    assert!(
        gather(&lines, &mut seen, COLD_START, |seen| seen.iter().any(|line| line == "shown /accounts")),
        "the background shell reported no view: {seen:?}"
    );
    assert!(
        !gather(&lines, &mut seen, LINK_WITHIN + Duration::from_secs(1), visible),
        "a background start showed the window: {seen:?}"
    );

    let (status, stderr) = leave(
        shell(&engine.0)
            .arg("ownmcp://assistant/claude-desktop")
            .spawn()
            .unwrap_or_else(|error| panic!("the second shell does not start: {error}")),
    );
    assert!(status.success(), "the launch with a link ended with {status:?}: {stderr}");
    assert!(
        gather(&lines, &mut seen, WAIT, visible),
        "no window for a link to the hidden app while the engine waits: {seen:?}"
    );
    assert_eq!(reports(&seen), ["shown /accounts"], "the link was reported before the engine ran");
}
