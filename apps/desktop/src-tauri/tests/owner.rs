#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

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

fn engines(home: &Path) -> Vec<(u32, u32)> {
    let data = format!("XDG_DATA_HOME={}", home.join("data").display());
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

fn answering(home: &Path) -> bool {
    Command::new(ENGINE)
        .arg("doctor")
        .env("HOME", home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn owner_of(home: &Path, owner: &Child) -> Vec<(u32, u32)> {
    let deadline = Instant::now() + WAIT;
    loop {
        let found = engines(home);
        if answering(home) && found.len() == 1 && found[0].1 == owner.id() {
            std::thread::sleep(Duration::from_secs(2));
            return engines(home);
        }
        assert!(
            Instant::now() < deadline,
            "no single answering engine of shell {} within {WAIT:?}: {found:?}",
            owner.id()
        );
        std::thread::sleep(Duration::from_millis(200));
    }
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
            command
        };
        let (mut first, mut second) = (launch(), launch());
        let mut shells = [first.spawn(), second.spawn()]
            .map(|child| child.unwrap_or_else(|error| panic!("a shell does not start: {error}")))
            .map(|mut child| {
                let lines = child.stderr.take().map(lines).unwrap_or_else(|| panic!("the shell has no stderr"));
                (Running(child), lines)
            });
        let deadline = Instant::now() + COLD_START;
        let ended = loop {
            let ended = shells
                .iter_mut()
                .map(|(shell, _)| shell.0.try_wait().unwrap_or_else(|error| panic!("a shell cannot be awaited: {error}")))
                .collect::<Vec<_>>();
            if ended.iter().any(Option::is_some) {
                break ended;
            }
            assert!(Instant::now() < deadline, "round {round}: neither shell ended within {COLD_START:?}");
            std::thread::sleep(Duration::from_millis(100));
        };
        let (owner, lines) = match ended.as_slice() {
            [None, Some(status)] | [Some(status), None] => {
                let expected = if bus.is_some() { Some(3) } else { Some(0) };
                assert_eq!(status.code(), expected, "round {round}: the later shell ended with {status:?}");
                let at = usize::from(ended[0].is_some());
                (&shells[at].0.0, &shells[at].1)
            }
            _ => panic!("round {round}: both shells ended: {ended:?}"),
        };
        assert!(started(lines, WAIT), "round {round}: the remaining shell wrote no started line");
        let found = owner_of(&home, owner);
        assert_eq!(found.len(), 1, "round {round}: engines {found:?}");
    }
}

#[test]
fn a_launch_after_the_owner_was_killed_owns_one_answering_engine() {
    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("successor");
    let mut first = shell(&home).spawn().unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let lines_of_first = first.stderr.take().map(lines).unwrap_or_else(|| panic!("the shell has no stderr"));
    let mut first = Running(first);
    assert!(started(&lines_of_first, COLD_START), "the first shell wrote no started line");
    let before = owner_of(&home, &first.0);
    first.0.kill().unwrap_or_else(|error| panic!("the first shell cannot be killed: {error}"));
    first.0.wait().unwrap_or_else(|error| panic!("the first shell cannot be awaited: {error}"));

    let mut successor = shell(&home).spawn().unwrap_or_else(|error| panic!("the next shell does not start: {error}"));
    let lines_of_successor = successor.stderr.take().map(lines).unwrap_or_else(|| panic!("the shell has no stderr"));
    let successor = Running(successor);
    assert!(started(&lines_of_successor, COLD_START), "the next shell wrote no started line");
    let after = owner_of(&home, &successor.0);

    assert_eq!(after.len(), 1, "engines after the takeover {after:?}");
    assert_ne!(after[0].0, before[0].0, "the engine of the killed shell still answers");
}

#[test]
fn losing_the_owners_session_bus_ends_it_and_leaves_one_owner_after_it() {
    use std::os::unix::process::ExitStatusExt;

    let _bus = SESSION_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let home = home("bus-lost");
    let mut daemon = tool("dbus-daemon", &["--session", "--nofork", "--print-address=1"])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap_or_else(|error| panic!("dbus-daemon does not start: {error}"));
    let address = daemon
        .stdout
        .take()
        .map(lines)
        .unwrap_or_else(|| panic!("dbus-daemon has no stdout"))
        .recv_timeout(WAIT)
        .unwrap_or_else(|error| panic!("dbus-daemon printed no address: {error}"));
    let daemon = Running(daemon);
    let on_bus = |bus: Option<&str>| {
        let mut launch = shell(&home);
        if let Some(address) = bus {
            launch.env("DBUS_SESSION_BUS_ADDRESS", address);
        }
        launch
    };
    let mut first = on_bus(Some(&address))
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let lines_of_first = first.stderr.take().map(lines).unwrap_or_else(|| panic!("the shell has no stderr"));
    let mut first = Running(first);
    assert!(started(&lines_of_first, COLD_START), "the first shell wrote no started line");
    let before = owner_of(&home, &first.0);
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

    let mut next = on_bus(Some(&address))
        .spawn()
        .unwrap_or_else(|error| panic!("the next shell does not start: {error}"));
    let lines_of_next = next.stderr.take().map(lines).unwrap_or_else(|| panic!("the shell has no stderr"));
    let next = Running(next);
    assert!(started(&lines_of_next, COLD_START), "the next shell wrote no started line");
    let after = owner_of(&home, &next.0);
    assert_ne!(after[0].0, before[0].0, "the engine of the ended shell still answers");

    for bus in [Some(address.as_str()), None] {
        let (status, stderr) = leave(on_bus(bus).spawn().unwrap_or_else(|error| panic!("another shell does not start: {error}")));
        assert_eq!(status.code(), Some(3), "the shell on bus {bus:?} ended with {status:?}: {stderr}");
        assert!(!stderr.lines().any(|line| line == "started"), "the shell on bus {bus:?} started: {stderr}");
    }
    assert_eq!(owner_of(&home, &next.0), after, "the engines changed after more launches");
}
