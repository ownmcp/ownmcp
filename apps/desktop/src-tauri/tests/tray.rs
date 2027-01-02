#![cfg(target_os = "linux")]

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use zbus::blocking::Connection;
use zbus::blocking::fdo::DBusProxy;
use zbus::names::BusName;
use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

mod home;
mod opener;

use home::Home;

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const ENGINE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../engine/dist/ownmcp-engine");
const COLD_START: Duration = Duration::from_secs(600);
const ITEM: &str = "/org/ayatana/NotificationItem/tray_icon_tray_app_main";
const FOCUS: Duration = Duration::from_secs(10);
const READS_OF_THE_START: Duration = Duration::from_secs(8);
const PAUSED: &str = "An update is installing. Restart returns when it finishes.";
const RC: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <focus><focusNew>no</focusNew><followMouse>no</followMouse></focus>
</openbox_config>
"#;

struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn spawn(command: &mut Command, what: &str) -> Process {
    Process(command.spawn().unwrap_or_else(|error| panic!("{what} does not start: {error}")))
}

fn output(program: &str, args: &[&str]) -> String {
    let output = Command::new("timeout")
        .arg("5")
        .arg(program)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .unwrap_or_else(|error| panic!("{program} does not run: {error}"));
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn until<T>(within: Duration, what: &str, mut found: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + within;
    loop {
        if let Some(value) = found() {
            return value;
        }
        assert!(Instant::now() < deadline, "no {what} within {within:?}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct Generation {
    pid: u32,
    start: u64,
}

fn generations(shell: u32) -> Vec<Generation> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    entries
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<u32>().ok())
        .filter_map(|pid| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            let fields: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
            let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
            let supervised = cmdline.split(|byte| *byte == 0).any(|argument| argument == b"--supervised");
            (fields.first() != Some(&"Z") && fields.get(1)?.parse::<u32>().ok()? == shell && supervised).then_some(Generation {
                pid,
                start: fields.get(19)?.parse().ok()?,
            })
        })
        .collect()
}

fn alive(generation: Generation) -> bool {
    std::fs::read_to_string(format!("/proc/{}/stat", generation.pid))
        .ok()
        .and_then(|stat| {
            let fields: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
            Some(fields.first() != Some(&"Z") && fields.get(19)?.parse::<u64>().ok()? == generation.start)
        })
        .unwrap_or(false)
}

fn listening_endpoints() -> Vec<u64> {
    std::fs::read_to_string("/proc/net/unix")
        .unwrap_or_default()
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

fn qualified(home: &Home, generation: Generation) -> bool {
    let home = home.path();
    let data = format!("XDG_DATA_HOME={}", home.join("data").display());
    let ours = std::fs::read(format!("/proc/{}/environ", generation.pid))
        .is_ok_and(|environ| environ.split(|byte| *byte == 0).any(|variable| variable == data.as_bytes()));
    ours && serves(generation.pid)
        && Command::new("timeout")
            .arg("5")
            .arg(ENGINE)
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

#[derive(Debug, PartialEq, Eq)]
struct Row {
    label: String,
    enabled: bool,
    kind: String,
}

fn plain<'a>(value: &'a Value<'a>) -> &'a Value<'a> {
    match value {
        Value::Value(inner) => plain(inner),
        other => other,
    }
}

type Layout = (u32, (i32, HashMap<String, OwnedValue>, Vec<OwnedValue>));

struct Tray {
    connection: Connection,
    name: String,
    menu: OwnedObjectPath,
}

impl Tray {
    fn find(connection: Connection, shell: u32) -> Tray {
        let bus = DBusProxy::new(&connection).unwrap_or_else(|error| panic!("the bus has no proxy: {error}"));
        let name = until(COLD_START, "status notifier item of the shell", || {
            bus.list_names().ok()?.into_iter().map(|name| name.to_string()).find(|name| {
                name.starts_with(':')
                    && BusName::try_from(name.as_str())
                        .ok()
                        .and_then(|bus_name| bus.get_connection_unix_process_id(bus_name).ok())
                        == Some(shell)
                    && Self::property(&connection, name, "Menu").is_some()
            })
        });
        let menu = Self::property(&connection, &name, "Menu")
            .and_then(|menu| OwnedObjectPath::try_from(menu).ok())
            .unwrap_or_else(|| panic!("the item has no menu path"));
        Tray { connection, name, menu }
    }

    fn property(connection: &Connection, name: &str, property: &str) -> Option<OwnedValue> {
        connection
            .call_method(
                Some(name),
                ITEM,
                Some("org.freedesktop.DBus.Properties"),
                "Get",
                &("org.kde.StatusNotifierItem", property),
            )
            .ok()?
            .body()
            .deserialize::<OwnedValue>()
            .ok()
    }

    fn text(&self, property: &str) -> String {
        Self::property(&self.connection, &self.name, property)
            .and_then(|value| match plain(&value) {
                Value::Str(text) => Some(text.to_string()),
                _ => None,
            })
            .unwrap_or_default()
    }

    fn rows(&self) -> Vec<(i32, Row)> {
        let reply = self
            .connection
            .call_method(
                Some(self.name.as_str()),
                &self.menu,
                Some("com.canonical.dbusmenu"),
                "GetLayout",
                &(0i32, -1i32, Vec::<String>::new()),
            )
            .unwrap_or_else(|error| panic!("the menu has no layout: {error}"));
        let (_, (_, _, children)): Layout = reply
            .body()
            .deserialize()
            .unwrap_or_else(|error| panic!("the layout has another shape: {error}"));
        children
            .iter()
            .map(|child| {
                let Value::Structure(fields) = plain(child) else {
                    panic!("a menu child is no structure: {child:?}");
                };
                let [Value::I32(id), Value::Dict(properties), _] = fields.fields() else {
                    panic!("a menu child has other fields: {child:?}");
                };
                let property = |key: &str| {
                    properties
                        .iter()
                        .find(|(name, _)| matches!(plain(name), Value::Str(name) if name.as_str() == key))
                        .map(|(_, value)| plain(value).try_clone().unwrap_or_else(|error| panic!("{key} cannot be read: {error}")))
                };
                let text = |key: &str, default: &str| match property(key) {
                    Some(Value::Str(text)) => text.to_string(),
                    _ => default.to_owned(),
                };
                let enabled = !matches!(property("enabled"), Some(Value::Bool(false)));
                (
                    *id,
                    Row {
                        label: text("label", ""),
                        enabled,
                        kind: text("type", "standard"),
                    },
                )
            })
            .collect()
    }

    fn state(&self) -> String {
        self.rows().first().map(|(_, row)| row.label.clone()).unwrap_or_default()
    }

    fn click(&self, position: usize) {
        let id = self.rows()[position].0;
        self.connection
            .call_method(
                Some(self.name.as_str()),
                &self.menu,
                Some("com.canonical.dbusmenu"),
                "Event",
                &(id, "clicked", Value::from(0i32), 0u32),
            )
            .unwrap_or_else(|error| panic!("the menu refused a click: {error}"));
    }

    fn icon(&self) -> PathBuf {
        PathBuf::from(self.text("IconThemePath")).join(format!("{}.png", self.text("IconName")))
    }

    fn marked(&self) -> bool {
        let path = self.icon();
        let file = std::fs::File::open(&path).unwrap_or_else(|error| panic!("the menu bar icon {} cannot be read: {error}", path.display()));
        let mut reader = png::Decoder::new(BufReader::new(file))
            .read_info()
            .unwrap_or_else(|error| panic!("the menu bar icon is no PNG: {error}"));
        let mut pixels = vec![0; reader.output_buffer_size().unwrap_or_default()];
        let info = reader
            .next_frame(&mut pixels)
            .unwrap_or_else(|error| panic!("the menu bar icon has no frame: {error}"));
        assert_eq!(info.color_type, png::ColorType::Rgba, "the menu bar icon has another colour type");
        pixels[..info.buffer_size()]
            .as_chunks::<4>()
            .0
            .iter()
            .any(|pixel| pixel[0] > 200 && pixel[1] < 40 && pixel[2] < 60 && pixel[3] == 255)
    }
}

static SCREEN: Mutex<()> = Mutex::new(());

struct Desk {
    shell: home::Shell,
    input: ChildStdin,
    lines: Arc<Mutex<Vec<String>>>,
    commands: usize,
    competitor: u64,
    _window_manager: Process,
    _competitor: Process,
    home: Home,
    _screen: MutexGuard<'static, ()>,
}

impl Desk {
    fn seen(&self) -> Vec<String> {
        self.lines.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn line(&self, within: Duration, after: usize, wanted: impl Fn(&str) -> bool) -> usize {
        until(within, "expected shell line", || {
            self.seen().iter().skip(after).position(|line| wanted(line)).map(|index| index + after)
        })
    }

    fn drive(&mut self, step: &str) {
        self.commands += 1;
        writeln!(self.input, "{step}").unwrap_or_else(|error| panic!("the driver takes no {step}: {error}"));
        let dispatched = format!("driver {} dispatched", self.commands);
        self.line(Duration::from_secs(15), 0, |line| line == dispatched);
    }

    fn recovery(&mut self) -> serde_json::Value {
        let before = self.seen().len();
        self.drive("recovery");
        let at = self.line(FOCUS, before, |line| line.starts_with("driver recovery "));
        let report = self.seen()[at].trim_start_matches("driver recovery ").to_owned();
        serde_json::from_str(&report).unwrap_or_else(|error| panic!("the recovery report {report} is no JSON: {error}"))
    }

    fn accounts(&mut self) -> String {
        let before = self.seen().len();
        self.drive("accounts");
        let at = self.line(FOCUS, before, |line| line.starts_with("driver accounts "));
        self.seen()[at].trim_start_matches("driver accounts ").to_owned()
    }

    fn focused(&mut self) -> bool {
        let before = self.seen().len();
        self.drive("state");
        let at = self.line(FOCUS, before, |line| line.starts_with("driver state "));
        self.seen()[at].contains(r#""focused":true"#)
    }

    fn pid(&self) -> u32 {
        self.shell.child.id()
    }

    fn client(&self) -> Option<u64> {
        output("xdotool", &["search", "--pid", &self.pid().to_string(), "--name", "^OwnMCP$"])
            .lines()
            .find(|id| output("xprop", &["-id", id.trim(), "WM_NAME"]).trim().ends_with("= \"OwnMCP\""))
            .and_then(|id| id.trim().parse().ok())
    }

    fn viewable(&self) -> bool {
        self.client()
            .is_some_and(|client| output("xwininfo", &["-id", &client.to_string()]).contains("Map State: IsViewable"))
    }

    fn front(&self) -> bool {
        self.viewable() && self.client().is_some_and(|client| active() == Some(client))
    }

    fn forward(&self, what: &str) {
        let deadline = Instant::now() + FOCUS;
        while !self.front() {
            if Instant::now() > deadline {
                let windows = output("xdotool", &["search", "--pid", &self.pid().to_string()]);
                let named: Vec<String> = windows
                    .lines()
                    .map(|id| {
                        format!(
                            "{id} {} {}",
                            output("xprop", &["-id", id, "WM_NAME"]).trim(),
                            output("xwininfo", &["-id", id])
                                .lines()
                                .find(|line| line.contains("Map State"))
                                .unwrap_or_default()
                                .trim()
                        )
                    })
                    .collect();
                panic!(
                    "no {what} within {FOCUS:?}: client {:?}, active {:?}, windows {named:#?}",
                    self.client(),
                    active()
                );
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn hide(&mut self) {
        self.drive("hide");
        until(FOCUS, "hidden window", || (!self.viewable()).then_some(()));
    }

    fn yield_focus(&self) {
        output("xdotool", &["windowactivate", &self.competitor.to_string()]);
        until(FOCUS, "active competitor", || (active() == Some(self.competitor)).then_some(()));
    }
}

fn active() -> Option<u64> {
    let root = output("xprop", &["-root", "_NET_ACTIVE_WINDOW"]);
    u64::from_str_radix(root.rsplit_once("# 0x")?.1.trim(), 16).ok()
}

fn desk() -> Desk {
    desk_of(home::home("tray"), Path::new(SHELL))
}

fn desk_of(folder: Home, program: &Path) -> Desk {
    let launch = shell_in(folder.path(), program);
    desk_from(folder, launch)
}

fn desk_from(folder: Home, mut launch: Command) -> Desk {
    let screen = SCREEN.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let home = folder.path();
    let rc = home.join("rc.xml");
    std::fs::write(&rc, RC).unwrap_or_else(|error| panic!("the test cannot write {}: {error}", rc.display()));
    let log = home.join("openbox.log");
    let messages = std::fs::File::create(&log).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", log.display()));
    let errors = messages
        .try_clone()
        .unwrap_or_else(|error| panic!("the test cannot share {}: {error}", log.display()));
    let mut window_manager = spawn(Command::new("openbox").arg("--config-file").arg(&rc).stdout(messages).stderr(errors), "openbox");
    until(Duration::from_secs(10), "window manager", || {
        if let Ok(Some(status)) = window_manager.0.try_wait() {
            let messages = std::fs::read_to_string(&log).unwrap_or_default();
            panic!("openbox ended with {status} before it managed the screen: {messages}");
        }
        output("xprop", &["-root", "_NET_SUPPORTING_WM_CHECK"]).contains("window id").then_some(())
    });
    let competitor_process = spawn(
        Command::new("xmessage")
            .args(["-name", "ownmcp-competitor", "-geometry", "300x100+500+500", "competitor"])
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
        "xmessage",
    );
    let competitor = until(Duration::from_secs(10), "competitor window", || {
        output("xdotool", &["search", "--classname", "^ownmcp-competitor$"])
            .lines()
            .find_map(|id| id.trim().parse().ok())
    });
    let mut child = launch
        .arg("--background")
        .env("OWNMCP_PROBE_MODE", "driver")
        .env("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let input = child.stdin.take().unwrap_or_else(|| panic!("the shell has no stdin"));
    let stderr = child.stderr.take().unwrap_or_else(|| panic!("the shell has no stderr"));
    let lines = Arc::new(Mutex::new(Vec::new()));
    let written = Arc::clone(&lines);
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            written.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(line);
        }
    });
    Desk {
        shell: folder.shell(child),
        input,
        lines,
        commands: 0,
        competitor,
        _window_manager: window_manager,
        _competitor: competitor_process,
        home: folder,
        _screen: screen,
    }
}

fn shell_in(home: &Path, program: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .env("HOME", home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"));
    command
}

fn row(label: &str, enabled: bool, kind: &str) -> Row {
    Row {
        label: label.to_owned(),
        enabled,
        kind: kind.to_owned(),
    }
}

fn menu(state: &str) -> Vec<Row> {
    vec![
        row(state, true, "standard"),
        row("", true, "separator"),
        row("Open OwnMCP", true, "standard"),
        row("", true, "separator"),
        row("Quit", true, "standard"),
    ]
}

#[test]
fn the_tray_follows_the_engine_and_brings_the_window_to_the_front() {
    let mut desk = desk();
    let connection = zbus::blocking::connection::Builder::session()
        .and_then(|builder| builder.method_timeout(Duration::from_secs(5)).build())
        .unwrap_or_else(|error| panic!("the test has no session bus: {error}"));
    let watcher = DBusProxy::new(&connection)
        .and_then(|bus| Ok(bus.name_has_owner(BusName::from_static_str("org.kde.StatusNotifierWatcher")?)?))
        .unwrap_or_else(|error| panic!("the bus cannot answer: {error}"));
    assert!(!watcher, "a status notifier watcher runs on the test bus");
    let tray = Tray::find(connection, desk.pid());
    until(COLD_START, "running engine", || (tray.state() == "Engine running").then_some(()));
    desk.line(COLD_START, 0, |line| line == "shown /accounts" || line.starts_with("shown /accounts "));

    let rows: Vec<Row> = tray.rows().into_iter().map(|(_, row)| row).collect();
    assert_eq!(rows, menu("Engine running"), "the menu has other entries");
    assert!(!tray.marked(), "the menu bar icon carries the stop mark while the engine runs");

    assert!(!desk.viewable(), "the background start mapped the window");
    desk.yield_focus();
    tray.click(2);
    desk.forward("window in front after Open from hidden");

    desk.yield_focus();
    assert!(desk.viewable(), "the window left the screen when the competitor took focus");
    tray.click(2);
    desk.forward("window in front after Open while mapped behind");

    desk.drive("minimize");
    until(FOCUS, "minimized window", || (!desk.viewable()).then_some(()));
    desk.yield_focus();
    tray.click(2);
    desk.forward("window in front after Open from minimized");

    let started = Instant::now();
    let mut killed = Vec::new();
    for kill in 1..=5 {
        let generation = until(Duration::from_secs(50), "answering engine generation", || {
            generations(desk.pid())
                .into_iter()
                .find(|generation| !killed.contains(generation) && qualified(&desk.home, *generation))
        });
        until(FOCUS, &format!("running label before kill {kill}"), || {
            (tray.state() == "Engine running").then_some(())
        });
        output("kill", &["-KILL", &generation.pid.to_string()]);
        until(Duration::from_secs(50), "end of the killed generation", || (!alive(generation)).then_some(()));
        killed.push(generation);
        assert!(started.elapsed() < Duration::from_secs(60), "the kills took longer than 60 s");
    }
    until(Duration::from_secs(50), "stop after five kills", || {
        (tray.state() == "The engine stopped").then_some(())
    });
    let settle = Instant::now() + Duration::from_secs(3);
    while Instant::now() < settle {
        assert_eq!(generations(desk.pid()), Vec::new(), "an engine runs after the stop");
        std::thread::sleep(Duration::from_millis(20));
    }
    let rows: Vec<Row> = tray.rows().into_iter().map(|(_, row)| row).collect();
    assert_eq!(rows, menu("The engine stopped"), "the stopped menu has other entries");
    assert!(tray.marked(), "the menu bar icon has no stop mark while the engine is stopped");

    desk.drive("hide");
    until(FOCUS, "hidden window", || (!desk.viewable()).then_some(()));
    desk.yield_focus();
    let before = desk.seen().len();
    tray.click(0);
    let admitted = desk.line(FOCUS, before, |line| line.starts_with("admitted "));
    desk.line(FOCUS, admitted, |line| line == "shown /settings" || line.starts_with("shown /settings "));
    desk.forward("window in front on Settings");

    desk.drive("click restart-engine");
    let restarted = until(Duration::from_secs(15), "restarted engine", || generations(desk.pid()).into_iter().next());
    let mut started = HashSet::from([restarted]);
    let settle = Instant::now() + Duration::from_secs(5);
    while Instant::now() < settle {
        started.extend(generations(desk.pid()));
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(started, HashSet::from([restarted]), "the restart started more than one engine");
    until(Duration::from_secs(15), "answering engine after the restart", || {
        qualified(&desk.home, restarted).then_some(())
    });
    until(Duration::from_secs(15), "running engine after the restart", || {
        (tray.state() == "Engine running").then_some(())
    });
    assert!(!tray.marked(), "the menu bar icon keeps the stop mark after the restart");
    let icon = tray.icon();

    let before = desk.seen().len();
    desk.drive("pause");
    desk.line(FOCUS, before, |line| line == "driver pause held");
    until(FOCUS, "end of the paused engine", || (!alive(restarted)).then_some(()));
    until(FOCUS, "paused label", || (tray.state() == "Engine paused").then_some(()));
    let rows: Vec<Row> = tray.rows().into_iter().map(|(_, row)| row).collect();
    assert_eq!(rows, menu("Engine paused"), "the paused menu has other entries");
    assert!(!tray.marked(), "the menu bar icon carries the stop mark while the engine is paused");
    let deadline = Instant::now() + FOCUS;
    let row = loop {
        let row = desk.recovery();
        if row["lines"][1] == PAUSED || Instant::now() > deadline {
            break row;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(row["lines"][1], PAUSED, "Settings shows another recovery row while paused: {row}");
    assert_eq!(row["visible"], true, "Settings hides the restart while paused: {row}");
    assert_eq!(row["disabled"], true, "Settings offers the restart while paused: {row}");

    let before = desk.seen().len();
    desk.drive("click restart-engine");
    let settle = Instant::now() + Duration::from_secs(5);
    while Instant::now() < settle {
        assert_eq!(generations(desk.pid()), Vec::new(), "an engine runs during the pause");
        std::thread::sleep(Duration::from_millis(20));
    }
    let seen = desk.seen();
    assert!(
        !seen[before..].iter().any(|line| line == "entered restart"),
        "the paused restart button reached the shell: {seen:#?}"
    );
    let before = seen.len();
    desk.drive("invoke restart");
    let answer = desk.line(FOCUS, before, |line| line.starts_with("shown probe restart "));
    assert_eq!(
        desk.seen()[answer],
        r#"shown probe restart 1 refused {"refused":"not_stopped"}"#,
        "the shell admitted a restart during the pause"
    );
    assert_eq!(generations(desk.pid()), Vec::new(), "an engine runs after the refused restart");
    assert_eq!(tray.state(), "Engine paused", "the refused restart left the pause");

    desk.drive("resume");
    let resumed = until(Duration::from_secs(15), "engine after the pause", || generations(desk.pid()).into_iter().next());
    until(Duration::from_secs(15), "answering engine after the pause", || {
        qualified(&desk.home, resumed).then_some(())
    });
    until(Duration::from_secs(15), "running engine after the pause", || {
        (tray.state() == "Engine running").then_some(())
    });
    assert_eq!(tray.icon(), icon, "the shell replaced the menu bar icon while its mark stayed the same");

    desk.drive("hide");
    until(FOCUS, "hidden window", || (!desk.viewable()).then_some(()));
    desk.yield_focus();
    let before = desk.seen().len();
    tray.click(0);
    desk.line(FOCUS, before, |line| line == "shown /settings" || line.starts_with("shown /settings "));
    desk.forward("window in front on the page it had");

    let last = generations(desk.pid());
    tray.click(4);
    let exit = until(Duration::from_secs(15), "shell exit after Quit", || desk.shell.child.try_wait().ok().flatten());
    let seen = desk.seen();
    assert!(exit.success(), "the shell ended with {exit}: {seen:#?}");
    assert_eq!(last, vec![resumed], "another engine ran before Quit");
    assert!(
        seen.contains(&format!("engine retired {}", resumed.pid)) && !seen.iter().any(|line| line.starts_with("engine not retired")),
        "the shell did not retire the resumed engine: {seen:#?}"
    );
    assert!(!alive(resumed), "the resumed engine outlived the shell");
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Asked {
    Shown {
        entry: Option<String>,
        icon: String,
        title: String,
        text: String,
        actions: Vec<String>,
    },
    Closed(u32),
}

const OBJECT: &str = "/org/freedesktop/Notifications";
const SERVICE: &str = "org.freedesktop.Notifications";

type Bus = zbus::blocking::Connection;

fn serve(connection: &Bus) {
    connection
        .request_name(SERVICE)
        .unwrap_or_else(|error| panic!("the test cannot serve notifications: {error}"));
}

fn signal(connection: &Bus, name: &str, body: impl serde::Serialize + zbus::zvariant::DynamicType) {
    connection
        .emit_signal(None::<BusName>, OBJECT, SERVICE, name, &body)
        .unwrap_or_else(|error| panic!("the test cannot send {name}: {error}"));
}

#[derive(Clone, Default)]
struct Notifications(Arc<Mutex<Vec<Asked>>>);

impl Notifications {
    fn connected(&self) -> Bus {
        zbus::blocking::connection::Builder::session()
            .and_then(|builder| builder.serve_at(OBJECT, self.clone())?.build())
            .unwrap_or_else(|error| panic!("the test cannot serve notifications: {error}"))
    }

    fn list(&self) -> Vec<Asked> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn note(&self, asked: Asked) -> u32 {
        let mut list = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        list.push(asked);
        u32::try_from(list.len()).unwrap_or(u32::MAX)
    }
}

#[zbus::interface(name = "org.freedesktop.Notifications")]
impl Notifications {
    fn get_capabilities(&self) -> Vec<String> {
        ["actions", "body", "body-markup"].map(str::to_owned).to_vec()
    }

    #[allow(clippy::too_many_arguments)]
    fn notify(
        &self,
        _app: &str,
        _replaces: u32,
        icon: String,
        title: String,
        text: String,
        actions: Vec<String>,
        mut hints: HashMap<String, OwnedValue>,
        _expires: i32,
    ) -> u32 {
        let entry = hints.remove("desktop-entry").and_then(|entry| String::try_from(entry).ok());
        self.note(Asked::Shown {
            entry,
            icon,
            title,
            text,
            actions,
        })
    }

    fn close_notification(&self, id: u32) -> zbus::fdo::Result<()> {
        let is_open = {
            let list = self.list();
            let at = usize::try_from(id).unwrap_or_default();
            matches!(list.get(at.wrapping_sub(1)), Some(Asked::Shown { .. })) && !list.contains(&Asked::Closed(id))
        };
        self.note(Asked::Closed(id));
        if is_open {
            Ok(())
        } else {
            Err(zbus::fdo::Error::Failed("no such notification".to_owned()))
        }
    }
}

fn packaged() -> String {
    let linux: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.linux.conf.json")).unwrap_or_else(|error| panic!("tauri.linux.conf.json is no JSON: {error}"));
    linux["productName"]
        .as_str()
        .unwrap_or_else(|| panic!("the package for Linux has no name"))
        .to_owned()
}

fn notice(label: &str) -> Asked {
    Asked::Shown {
        entry: Some(packaged()),
        icon: String::new(),
        title: "You are signed out of R&D".to_owned(),
        text: format!("{label}: Sign in to R&amp;D &lt;again&gt;."),
        actions: vec!["default".to_owned(), "Open OwnMCP".to_owned()],
    }
}

#[test]
fn an_account_in_need_marks_the_tray_and_opens_its_page_from_one_notification() {
    let mut desk = desk();
    let service = Notifications::default();
    let connection = service.connected();
    let pressed = |id: u32, action: &str| signal(&connection, "ActionInvoked", (id, action));
    let reader = zbus::blocking::connection::Builder::session()
        .and_then(|builder| builder.method_timeout(Duration::from_secs(5)).build())
        .unwrap_or_else(|error| panic!("the test has no session bus: {error}"));
    let tray = Tray::find(reader, desk.pid());
    desk.line(COLD_START, 0, |line| line == "accounts in need 0");
    desk.line(COLD_START, 0, |line| line == "shown /accounts" || line.starts_with("shown /accounts "));
    until(COLD_START, "running engine", || (tray.state() == "Engine running").then_some(()));

    desk.drive("need z0=<i>\"E&M\"</i>");
    desk.line(FOCUS, 0, |line| line.starts_with("NoticeFailed: "));
    assert_eq!(
        tray.state(),
        "You are signed out of R&D (<i>\"E&M\"</i>)",
        "the tray needs a notification service"
    );
    serve(&connection);

    desk.drive("need a1=Work");
    until(FOCUS, "first notification", || (service.list() == [notice("Work")]).then_some(()));
    let rows: Vec<Row> = tray.rows().into_iter().map(|(_, row)| row).collect();
    assert_eq!(
        rows,
        menu("You are signed out of R&D (Work)"),
        "the menu has other entries while one account needs the person"
    );
    assert!(tray.marked(), "the menu bar icon has no mark while an account needs the person");

    desk.drive("need a1=Work");
    desk.drive("need a1=Work,b2=Home");
    until(FOCUS, "second notification", || {
        (service.list() == [notice("Work"), notice("Home")]).then_some(())
    });
    assert_eq!(tray.state(), "2 accounts need a sign-in");

    assert!(!desk.viewable(), "a notification mapped the window");
    desk.yield_focus();
    let before = desk.seen().len();
    pressed(2, "other");
    pressed(9, "default");
    pressed(2, "default");
    desk.line(FOCUS, before, |line| line == "shown /accounts/b2" || line.starts_with("shown /accounts/b2 "));
    desk.forward("window in front after the press on a notification");
    let admitted = desk.seen().iter().skip(before).filter(|line| line.starts_with("admitted ")).count();
    assert_eq!(admitted, 1, "another press opened a page: {:#?}", desk.seen());

    until(FOCUS, "focus in the shell", || desk.focused().then_some(()));
    desk.drive("need a1=Work,b2=Home,c3=Club");
    let before = desk.seen().len();
    desk.drive("settings");
    desk.line(FOCUS, before, |line| line == "shown /settings" || line.starts_with("shown /settings "));
    desk.hide();
    desk.yield_focus();
    desk.drive("need a1=Work,b2=Home,c3=Club");
    let before = desk.seen().len();
    tray.click(0);
    desk.line(FOCUS, before, |line| line == "shown /accounts" || line.starts_with("shown /accounts "));
    desk.forward("window in front after the entry for several accounts");

    desk.drive("need a1=Work,c3=Club");
    until(FOCUS, "withdrawn notification", || {
        (service.list() == [notice("Work"), notice("Home"), Asked::Closed(2)]).then_some(())
    });

    let before = desk.seen().len();
    desk.drive("pause");
    until(FOCUS, "paused label", || (tray.state() == "Engine paused").then_some(()));
    assert!(tray.marked(), "the pause of the engine took the mark of the accounts away");
    desk.drive("resume");
    desk.line(COLD_START, before, |line| line == "accounts in need 0");
    until(FOCUS, "running label without accounts in need", || {
        (tray.state() == "Engine running").then_some(())
    });
    until(FOCUS, "icon without a mark", || (!tray.marked()).then_some(()));
    until(FOCUS, "last withdrawn notification", || {
        (service.list() == [notice("Work"), notice("Home"), Asked::Closed(2), Asked::Closed(1)]).then_some(())
    });

    desk.hide();
    desk.drive("need d4=<b>\"R&D\"</b>");
    until(FOCUS, "notification before the end", || {
        (service.list().last() == Some(&notice("&lt;b&gt;&quot;R&amp;D&quot;&lt;/b&gt;"))).then_some(())
    });
    let silent = service.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    desk.drive("quit");
    until(Duration::from_secs(15), "shell exit while the notification service does not answer", || {
        desk.shell.child.try_wait().ok().flatten()
    });
    drop(silent);
}

fn arrival(label: &str) -> Asked {
    Asked::Shown {
        entry: Some(packaged()),
        icon: String::new(),
        title: "A new assistant signed in".to_owned(),
        text: format!("“{label}” can use all your accounts. Not you? Open this to remove it."),
        actions: vec!["default".to_owned(), "Open OwnMCP".to_owned()],
    }
}

#[test]
fn a_new_assistant_is_reported_in_front_and_behind_and_its_notification_opens_its_link() {
    let mut desk = desk();
    let service = Notifications::default();
    let connection = service.connected();
    serve(&connection);
    let shows = |asked: &[Asked]| until(FOCUS, &format!("notifications {asked:?}"), || (service.list() == asked).then_some(()));
    desk.line(COLD_START, 0, |line| line == "accounts in need 0");
    desk.line(COLD_START, 0, |line| line == "shown /accounts" || line.starts_with("shown /accounts "));

    assert!(!desk.viewable(), "the window is open before the first arrival");
    desk.drive("arrive assistants=Claude Code (ownmcp)");
    shows(&[arrival("Claude Code (ownmcp)")]);
    assert!(!desk.viewable(), "a notification mapped the window");
    desk.yield_focus();
    let before = desk.seen().len();
    signal(&connection, "ActionInvoked", (1_u32, "default"));
    desk.line(FOCUS, before, |line| line == "shown /assistants" || line.starts_with("shown /assistants "));
    desk.forward("window in front after the press on the arrival");

    until(FOCUS, "focus in the shell", || desk.focused().then_some(()));
    desk.drive("need a1=Work");
    desk.drive("arrive settings/access=<b>R&D</b>");
    let both = [arrival("Claude Code (ownmcp)"), arrival("&lt;b&gt;R&amp;D&lt;/b&gt;")];
    shows(&both);
    desk.drive("need");
    let before = desk.seen().len();
    signal(&connection, "ActionInvoked", (2_u32, "default"));
    desk.line(FOCUS, before, |line| {
        line == "shown /settings/access" || line.starts_with("shown /settings/access ")
    });
    shows(&both);

    signal(&connection, "NotificationClosed", (1_u32, 2_u32));
    desk.drive("arrive assistants=Codex");
    until(FOCUS, "third arrival", || (service.list().last() == Some(&arrival("Codex"))).then_some(()));
    desk.drive("quit");
    until(Duration::from_secs(15), "shell exit after Quit", || desk.shell.child.try_wait().ok().flatten());
    let mut rest = service.list().split_off(3);
    rest.sort_by_key(|asked| format!("{asked:?}"));
    assert_eq!(
        rest,
        [Asked::Closed(2), Asked::Closed(3)],
        "a notification outlived the app that answers its press"
    );
}

#[test]
fn a_notification_belongs_to_the_service_that_showed_it_and_goes_with_the_app() {
    let mut desk = desk();
    let shows = |service: &Notifications, asked: &[Asked]| until(FOCUS, &format!("notifications {asked:?}"), || (service.list() == asked).then_some(()));
    let [first, second] = [Notifications::default(), Notifications::default()];
    let [before, after] = [first.connected(), second.connected()];
    desk.line(COLD_START, 0, |line| line == "accounts in need 0");
    desk.line(COLD_START, 0, |line| line == "shown /accounts" || line.starts_with("shown /accounts "));
    serve(&before);
    desk.drive("need a1=Work");
    shows(&first, &[notice("Work")]);
    before
        .release_name(SERVICE)
        .unwrap_or_else(|error| panic!("the first service cannot end: {error}"));
    serve(&after);

    let seen = desk.seen().len();
    signal(&after, "ActionInvoked", (1_u32, "default"));
    std::thread::sleep(Duration::from_millis(500));
    desk.drive("need b2=Home");
    shows(&second, &[notice("Home")]);
    signal(&after, "ActionInvoked", (1_u32, "default"));
    desk.line(FOCUS, seen, |line| line == "shown /accounts/b2" || line.starts_with("shown /accounts/b2 "));
    let admitted = desk.seen().iter().skip(seen).filter(|line| line.starts_with("admitted ")).count();
    assert_eq!(admitted, 1, "a press on a foreign notification opened a page: {:#?}", desk.seen());

    desk.hide();
    desk.drive("need b2=Home,c3=Club");
    shows(&second, &[notice("Home"), notice("Club")]);
    let seen = desk.seen().len();
    signal(&after, "NotificationClosed", (1_u32, 2_u32));
    signal(&after, "ActionInvoked", (2_u32, "default"));
    desk.line(FOCUS, seen, |line| line == "shown /accounts/c3" || line.starts_with("shown /accounts/c3 "));
    desk.hide();
    desk.drive("need c3=Club");
    desk.drive("need c3=Club,d4=Team");
    shows(&second, &[notice("Home"), notice("Club"), notice("Team")]);

    second.note(Asked::Closed(2));
    desk.drive("need d4=Team,e5=Shop");
    let refused = [
        notice("Home"),
        notice("Club"),
        notice("Team"),
        Asked::Closed(2),
        Asked::Closed(2),
        notice("Shop"),
    ];
    shows(&second, &refused);

    desk.drive("quit");
    until(Duration::from_secs(15), "shell exit after Quit", || desk.shell.child.try_wait().ok().flatten());
    let rest: Vec<Asked> = second.list().split_off(refused.len());
    assert!(
        rest.len() == 2 && [3, 6].iter().all(|id| rest.contains(&Asked::Closed(*id))),
        "notifications stay after the end of the app: {rest:?}"
    );
}

#[derive(Clone, Default)]
struct FileManager(Arc<Mutex<Vec<(Vec<String>, String)>>>);

#[zbus::interface(name = "org.freedesktop.FileManager1")]
impl FileManager {
    fn show_folders(&self, addresses: Vec<String>, startup: String) {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push((addresses, startup));
    }
}

#[test]
fn a_folder_opens_in_the_file_manager_of_the_desktop_and_its_path_reaches_no_log() {
    const NAME: &str = "org.freedesktop.FileManager1";
    let mut desk = desk();
    let folder = desk.home.path().join("a, b & 100%");
    std::fs::create_dir(&folder).unwrap_or_else(|error| panic!("the test cannot create the folder: {error}"));
    desk.line(COLD_START, 0, |line| line == "started");
    let manager = FileManager::default();
    let connection = zbus::blocking::connection::Builder::session()
        .and_then(|builder| builder.serve_at("/org/freedesktop/FileManager1", manager.clone())?.name(NAME)?.build())
        .unwrap_or_else(|error| panic!("the test cannot serve a file manager: {error}"));
    let step = format!("folder {}", folder.display());
    let answers = |desk: &mut Desk, outcome: &str| {
        let before = desk.seen().len();
        desk.drive(&step);
        let wanted = format!("driver folder {outcome}");
        desk.line(FOCUS, before, |line| line == wanted);
    };
    answers(&mut desk, "Opened");
    let address = format!("file://{}/a,%20b%20&%20100%25", desk.home.path().display());
    assert_eq!(
        *manager.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner),
        [(vec![address], String::new())]
    );
    connection
        .release_name(NAME)
        .unwrap_or_else(|error| panic!("the file manager cannot end: {error}"));
    answers(&mut desk, "Failed");
    std::fs::remove_dir(&folder).unwrap_or_else(|error| panic!("the test cannot remove the folder: {error}"));
    answers(&mut desk, "Unreachable");
    let named: Vec<String> = desk
        .seen()
        .into_iter()
        .filter(|line| line.contains("a, b") || line.contains("a,%20b"))
        .collect();
    assert_eq!(named, Vec::<String>::new(), "the log names the folder");
}

#[test]
fn a_quit_before_the_end_of_the_setup_waits_for_it_and_ends_the_app() {
    let mut desk = desk();

    desk.drive("quit");
    let [started, dispatched] = ["started", "driver 1 dispatched"].map(|wanted| desk.line(COLD_START, 0, |line| line == wanted));
    assert!(started < dispatched, "the driver ran the step before the end of the setup: {:#?}", desk.seen());
    let status = until(Duration::from_secs(30), "shell exit after an early Quit", || {
        desk.shell.child.try_wait().ok().flatten()
    });

    assert!(status.success(), "the shell ended with {status:?}: {:#?}", desk.seen());
}

fn engine_trees(home: &Path) -> usize {
    let ours = format!("HOME={}", home.display());
    let has = |pid: u32, file: &str, wanted: &str| {
        std::fs::read(format!("/proc/{pid}/{file}")).is_ok_and(|bytes| bytes.split(|byte| *byte == 0).any(|field| field == wanted.as_bytes()))
    };
    let engines: HashMap<u32, u32> = std::fs::read_dir("/proc")
        .unwrap_or_else(|error| panic!("/proc is unreadable: {error}"))
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<u32>().ok())
        .filter(|pid| has(*pid, "cmdline", "--supervised") && has(*pid, "environ", &ours))
        .filter_map(|pid| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            Some((pid, stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.parse().ok()?))
        })
        .collect();
    engines.values().filter(|parent| !engines.contains_key(parent)).count()
}

fn placed(folder: &Home, engine: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let program = folder.path().join("ownmcp");
    let script = folder.path().join("ownmcp-engine");
    std::fs::copy(SHELL, &program)
        .and_then(|_| std::fs::write(&script, engine))
        .and_then(|()| std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)))
        .unwrap_or_else(|error| panic!("the test cannot place a shell in {}: {error}", folder.path().display()));
    program
}

#[test]
fn an_account_that_signs_out_shows_it_in_the_open_window_before_the_next_minute() {
    let folder = home::home("signs-out");
    let bun = output("sh", &["-c", "command -v bun"]);
    let engine = concat!(env!("CARGO_MANIFEST_DIR"), "/../../engine/test/account-under-shell.ts");
    let root = folder.path().join("engine");
    let program = placed(&folder, &format!("#!/bin/sh\nexec '{}' '{engine}' '{}'\n", bun.trim(), root.display()));
    let mut desk = desk_of(folder, &program);
    desk.line(COLD_START, 0, |line| line == "accounts in need 0");
    desk.drive("focus");
    desk.forward("window in front");
    until(FOCUS, "focus in the shell", || desk.focused().then_some(()));
    until(COLD_START, "connected account", || {
        (desk.accounts() == r#"{"states":["Connected"],"count":null}"#).then_some(())
    });
    std::thread::sleep(READS_OF_THE_START);
    std::fs::write(root.join("signs-out"), "").unwrap_or_else(|error| panic!("the test cannot sign the account out: {error}"));
    until(FOCUS, "signed-out account with the count beside Integrations", || {
        (desk.accounts() == r#"{"states":["Signed out"],"count":"1"}"#).then_some(())
    });
}

struct Stopping {
    desk: Desk,
    tray: Tray,
    program: PathBuf,
    most: Arc<AtomicUsize>,
    watched: Arc<AtomicBool>,
}

impl Drop for Stopping {
    fn drop(&mut self) {
        self.watched.store(false, Ordering::SeqCst);
        let _ = std::fs::remove_file(&self.program);
        let _ = self.desk.input.write_all(b"quit\n");
    }
}

impl Stopping {
    fn begin(name: &str) -> Stopping {
        Stopping::begin_with(name, |_, _| {})
    }

    fn begin_with(name: &str, prepare: impl FnOnce(&Path, &mut Command)) -> Stopping {
        let folder = home::home(name);
        let script = format!("#!/bin/sh\n'{ENGINE}' \"$@\"\nwhile [ ! -e \"$HOME/ended\" ] && [ -e \"$HOME/ownmcp\" ]; do sleep 0.05; done\n");
        let program = placed(&folder, &script);
        let mut launch = shell_in(folder.path(), &program);
        prepare(folder.path(), &mut launch);
        let desk = desk_from(folder, launch);
        let connection = zbus::blocking::connection::Builder::session()
            .and_then(|builder| builder.method_timeout(Duration::from_secs(5)).build())
            .unwrap_or_else(|error| panic!("the test has no session bus: {error}"));
        let tray = Tray::find(connection, desk.pid());
        until(COLD_START, "running engine", || (tray.state() == "Engine running").then_some(()));
        desk.line(COLD_START, 0, |line| line.starts_with("shown /accounts"));
        let most = Arc::new(AtomicUsize::new(0));
        let watched = Arc::new(AtomicBool::new(true));
        let (seen, on, home) = (Arc::clone(&most), Arc::clone(&watched), desk.home.path().to_owned());
        std::thread::spawn(move || {
            while on.load(Ordering::SeqCst) {
                seen.fetch_max(engine_trees(&home), Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(10));
            }
        });
        tray.click(4);
        until(FOCUS, "closing label", || (tray.state() == "Closing OwnMCP").then_some(()));
        assert!(!desk.viewable(), "Quit showed the hidden window");
        Stopping {
            desk,
            tray,
            program,
            most,
            watched,
        }
    }

    fn open(&self, argument: Option<&str>) {
        let mut second = spawn(
            shell_in(self.desk.home.path(), &self.program).args(argument).stderr(Stdio::null()),
            "a second shell",
        );
        let status = until(FOCUS, "end of the second shell", || second.0.try_wait().ok().flatten());
        assert_eq!(status.code(), Some(0), "the start during the stop ended with {status:?}");
    }

    fn end_the_engine(&mut self) {
        assert_eq!(engine_trees(self.desk.home.path()), 1, "the engine ended before the test let it");
        std::fs::write(self.desk.home.path().join("ended"), "").unwrap_or_else(|error| panic!("the test cannot end the engine: {error}"));
        let status = until(FOCUS, "end of the first shell", || self.desk.shell.child.try_wait().ok().flatten());
        assert_eq!(status.code(), Some(0), "the first shell ended with {status:?}");
    }

    fn stays_closed(&self) {
        until(FOCUS, "end of every shell and engine", || {
            let ours = format!("HOME={}", self.desk.home.path().display());
            std::fs::read_dir("/proc")
                .ok()?
                .filter_map(|entry| std::fs::read(entry.ok()?.path().join("environ")).ok())
                .all(|environ| !String::from_utf8_lossy(&environ).contains(&ours))
                .then_some(())
        });
    }
}

fn opens_again(line: &str) -> bool {
    line.starts_with("opening again")
}

#[test]
fn two_links_during_the_stop_show_the_window_and_open_in_a_new_app_after_the_engine_has_ended() {
    let mut stopping = Stopping::begin("closing-link");

    stopping.open(Some("ownmcp://integration/github"));
    stopping.open(Some("ownmcp://settings"));
    until(FOCUS, "window during the stop", || stopping.desk.viewable().then_some(()));
    assert!(
        !stopping.desk.seen().iter().any(|line| opens_again(line)),
        "the app opened again before the engine ended"
    );
    stopping.end_the_engine();

    let again = stopping.desk.line(FOCUS, 0, |line| line == "opening again with 2 links");
    let first = stopping.desk.line(COLD_START, again, |line| line.starts_with("shown "));
    let page = stopping.desk.seen()[first].clone();
    assert!(page.starts_with("shown /settings"), "the new app opened {page:?} and lost the link");
    stopping.desk.line(FOCUS, again, |line| line == "window visible");
    until(COLD_START, "engine of the new app", || {
        (engine_trees(stopping.desk.home.path()) == 1).then_some(())
    });
    assert_eq!(stopping.most.load(Ordering::SeqCst), 1, "two engines ran at once");

    stopping.desk.commands = 0;
    stopping.desk.drive("quit");
    stopping.stays_closed();
    assert_eq!(
        stopping.desk.seen().iter().filter(|line| opens_again(line)).count(),
        1,
        "the app opened again after a plain Quit"
    );
}

#[test]
fn open_in_the_tray_during_the_stop_shows_the_window_and_opens_the_app_again() {
    let mut stopping = Stopping::begin("closing-tray");

    stopping.tray.click(2);
    until(FOCUS, "window during the stop", || stopping.desk.viewable().then_some(()));
    stopping.end_the_engine();

    let again = stopping.desk.line(FOCUS, 0, opens_again);
    stopping.desk.line(COLD_START, again, |line| line == "window visible");
    stopping.desk.commands = 0;
    stopping.desk.drive("quit");
    stopping.stays_closed();
}

#[test]
fn quit_after_a_start_and_a_background_start_during_the_stop_leave_the_app_closed() {
    let mut stopping = Stopping::begin("closing-quit");

    stopping.open(None);
    until(FOCUS, "window during the stop", || stopping.desk.viewable().then_some(()));
    stopping.tray.click(4);
    stopping.open(Some("--background"));
    stopping.end_the_engine();

    stopping.stays_closed();
    assert!(
        !stopping.desk.seen().iter().any(|line| opens_again(line)),
        "the app opened again after Quit: {:?}",
        stopping.desk.seen()
    );
}

fn with_a_browser(home: &Path, launch: &mut Command) {
    opener::opens_with(home, "x-scheme-handler/https", launch);
}

fn browser_of_the_app_after(desk: &mut Desk, before: usize) -> String {
    desk.line(COLD_START, before, |line| line.starts_with("shown "));
    desk.commands = 0;
    desk.drive("newest-version");
    until(FOCUS, "the browser", || opener::opened(desk.home.path()))
}

#[test]
fn the_app_that_opened_again_during_the_stop_starts_the_browser_as_the_user_started_ownmcp() {
    let mut stopping = Stopping::begin_with("closing-page", with_a_browser);

    stopping.open(None);
    stopping.end_the_engine();
    let again = stopping.desk.line(FOCUS, 0, opens_again);
    let browser = browser_of_the_app_after(&mut stopping.desk, again);
    stopping.desk.drive("quit");
    stopping.stays_closed();
    opener::opened_as_the_user_started_ownmcp(&browser, "https://ownmcp.dev/");
}

#[test]
fn the_app_that_restarted_after_an_update_starts_the_browser_as_the_user_started_ownmcp() {
    let folder = home::home("updated-page");
    let mut launch = shell_in(folder.path(), Path::new(SHELL));
    with_a_browser(folder.path(), &mut launch);
    let mut desk = desk_from(folder, launch);
    desk.line(COLD_START, 0, |line| line.starts_with("shown "));

    desk.drive("updated");
    let status = until(COLD_START, "end of the app before the update", || desk.shell.child.try_wait().ok().flatten());
    assert_eq!(status.code(), Some(0), "the app before the update ended with {status:?}");
    let before = desk
        .seen()
        .iter()
        .rposition(|line| line.starts_with("engine retired"))
        .expect("the engine ended");
    let browser = browser_of_the_app_after(&mut desk, before);
    desk.drive("quit");
    desk.line(FOCUS, before + 1, |line| line.starts_with("engine retired"));
    opener::opened_as_the_user_started_ownmcp(&browser, "https://ownmcp.dev/");
}
