#![cfg(target_os = "linux")]

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use zbus::blocking::Connection;
use zbus::blocking::fdo::DBusProxy;
use zbus::names::BusName;
use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const ENGINE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../engine/dist/ownmcp-engine");
const COLD_START: Duration = Duration::from_secs(600);
const ITEM: &str = "/org/ayatana/NotificationItem/tray_icon_tray_app_main";
const FOCUS: Duration = Duration::from_secs(10);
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

fn qualified(home: &std::path::Path, generation: Generation) -> bool {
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

struct Desk {
    home: PathBuf,
    shell: Process,
    input: ChildStdin,
    lines: Arc<Mutex<Vec<String>>>,
    commands: usize,
    competitor: u64,
    _window_manager: Process,
    _competitor: Process,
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

    fn pid(&self) -> u32 {
        self.shell.0.id()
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
    let home = PathBuf::from("/tmp").join(format!("ownmcp-tray-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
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
    let mut child = Command::new(SHELL)
        .arg("--background")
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
        home,
        shell: Process(child),
        input,
        lines,
        commands: 0,
        competitor,
        _window_manager: window_manager,
        _competitor: competitor_process,
    }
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
    let exit = until(Duration::from_secs(15), "shell exit after Quit", || desk.shell.0.try_wait().ok().flatten());
    let seen = desk.seen();
    assert!(exit.success(), "the shell ended with {exit}: {seen:#?}");
    assert_eq!(last, vec![resumed], "another engine ran before Quit");
    assert!(
        seen.contains(&format!("engine retired {}", resumed.pid)) && !seen.iter().any(|line| line.starts_with("engine not retired")),
        "the shell did not retire the resumed engine: {seen:#?}"
    );
    assert!(!alive(resumed), "the resumed engine outlived the shell");
}
