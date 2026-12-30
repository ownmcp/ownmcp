#![cfg(all(target_os = "linux", feature = "custom-protocol", feature = "webview-probe"))]

mod shell;

use gtk::prelude::{ContainerExt, GtkWindowExt, WidgetExt};
use shell::{Rect, Shell, WITHIN, closed_header, the_page_fills_the_client_area_from_its_top, the_pointer_reaches_the_page_at_the_client_origin, x11};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};
use zbus::blocking::{Connection, Proxy};
use zbus::zvariant::{OwnedObjectPath, OwnedValue};

static ONE_SESSION: Mutex<()> = Mutex::new(());
const TITLE: &str = "OwnMCP";
const CONTROLS: [&str; 4] = [
    "_NET_WM_ACTION_MINIMIZE",
    "_NET_WM_ACTION_MAXIMIZE_HORZ",
    "_NET_WM_ACTION_MAXIMIZE_VERT",
    "_NET_WM_ACTION_CLOSE",
];
const FRAME_ACTIONS: [&str; 3] = ["window.close", "window.minimize", "window.toggle-maximized"];
const INK: u32 = 150;
const GAP: usize = 2;
const EDGE: usize = 4;
const SNAP: f64 = 2.0;
const SENSITIVE: u64 = 1 << 24;
const REMOTE: &str = "org.gnome.Mutter.RemoteDesktop";
const BANNER: (f64, f64) = (640.0, 86.0);
const BELOW_THE_BANNER: (f64, f64) = (640.0, 500.0);
const LEFT_BUTTON: i32 = 272;
const ESCAPE: u32 = 1;
const A: u32 = 30;
const IN_FRONT: &str = "the other window is in front";

#[derive(Clone, Copy, Debug)]
enum Desktop {
    Gnome,
    Kde,
}

impl Desktop {
    fn manager(self) -> &'static str {
        match self {
            Desktop::Gnome => "Mutter",
            Desktop::Kde => "KWin",
        }
    }

    fn command(self) -> Command {
        match self {
            Desktop::Gnome => {
                let mut command = Command::new("mutter");
                command.args(["--x11", "--replace", "--sm-disable"]);
                command
            }
            Desktop::Kde => {
                let mut command = Command::new("kwin_x11");
                command.arg("--replace");
                command
            }
        }
    }
}

struct Compositor(Child);

impl Drop for Compositor {
    fn drop(&mut self) {
        let _ = Command::new("kill").args(["-TERM", "--", &format!("-{}", self.0.id())]).status();
        let _ = self.0.wait();
    }
}

fn poll<T>(what: &str, mut found: impl FnMut() -> Result<T, String>) -> T {
    let deadline = Instant::now() + WITHIN;
    loop {
        match found() {
            Ok(value) => return value,
            Err(last) => assert!(Instant::now() < deadline, "no {what} within {WITHIN:?}: {last}"),
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn manager() -> String {
    let check = x11::output("xprop", &["-root", "_NET_SUPPORTING_WM_CHECK"]);
    check
        .split_whitespace()
        .last()
        .filter(|id| id.starts_with("0x"))
        .map(|id| x11::output("xprop", &["-id", id, "_NET_WM_NAME"]))
        .unwrap_or_default()
}

fn session_bus() -> Connection {
    zbus::blocking::connection::Builder::session()
        .and_then(|builder| builder.method_timeout(Duration::from_secs(5)).build())
        .unwrap_or_else(|error| panic!("the test has no session bus: {error}"))
}

fn export_display() {
    let values: Vec<(&str, String)> = ["DISPLAY", "XAUTHORITY"]
        .into_iter()
        .filter_map(|name| Some((name, std::env::var(name).ok()?)))
        .collect();
    let environment: HashMap<&str, &str> = values.iter().map(|(name, value)| (*name, value.as_str())).collect();
    zbus::blocking::fdo::DBusProxy::new(&session_bus())
        .and_then(|bus| Ok(bus.update_activation_environment(environment)?))
        .unwrap_or_else(|error| panic!("the session bus keeps no display for the services it starts: {error}"));
}

fn compositor(desktop: Desktop) -> Compositor {
    export_display();
    let child = desktop
        .command()
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|error| panic!("{} does not start: {error}", desktop.manager()));
    let compositor = Compositor(child);
    let name = format!("\"{}\"", desktop.manager());
    poll(&format!("display managed by {}", desktop.manager()), || {
        let found = manager();
        if found.contains(&name) { Ok(()) } else { Err(found) }
    });
    compositor
}

#[derive(Clone, Copy, Debug)]
struct Frame {
    client: Rect,
    outer: Rect,
    top: f64,
}

fn frame(pid: u32) -> Result<Frame, String> {
    let client = x11::client(pid).ok_or("no client window")?;
    let [left, right, top, bottom] = x11::extents(client).ok_or_else(|| format!("the client {client:#x} has no _NET_FRAME_EXTENTS"))?;
    let rect = x11::geometry(client).ok_or("the client has no geometry")?;
    Ok(Frame {
        client: rect,
        outer: Rect {
            x: rect.x - left,
            y: rect.y - top,
            width: rect.width + left + right,
            height: rect.height + top + bottom,
        },
        top,
    })
}

fn framed(shell: &Shell, what: &str, wanted: impl Fn(&Frame) -> bool) -> Frame {
    poll(what, || match frame(shell.pid()) {
        Ok(found) if wanted(&found) => Ok(found),
        found => Err(format!("{found:?}")),
    })
}

fn allowed(pid: u32) -> Vec<String> {
    let client = x11::client(pid).unwrap_or_else(|| panic!("the window has no client"));
    x11::output("xprop", &["-id", &client.to_string(), "_NET_WM_ALLOWED_ACTIONS"])
        .split_once('=')
        .map(|(_, atoms)| atoms.split(',').map(|atom| atom.trim().to_owned()).collect())
        .unwrap_or_default()
}

struct Capture {
    area: Rect,
    bytes: Vec<u8>,
}

impl Capture {
    fn of(area: Rect) -> Capture {
        let crop = format!("{}x{}+{}+{}", area.width, area.height, area.x, area.y);
        let bytes = Command::new("import")
            .args(["-silent", "-window", "root", "-crop", &crop, "-depth", "8", "rgb:-"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .unwrap_or_else(|error| panic!("import does not run: {error}"))
            .stdout;
        assert_eq!(bytes.len() as f64, area.width * area.height * 3.0, "the capture of {area:?} has another size");
        Capture { area, bytes }
    }

    fn pixel(&self, x: usize, y: usize) -> u32 {
        let at = (y * self.area.width as usize + x) * 3;
        self.bytes[at..at + 3].iter().fold(0, |value, byte| value << 8 | u32::from(*byte))
    }
}

fn distance(left: u32, right: u32) -> u32 {
    [0, 8, 16].iter().map(|shift| ((left >> shift) & 0xff).abs_diff((right >> shift) & 0xff)).sum()
}

fn buttons(found: Frame) -> [Rect; 3] {
    poll("three buttons in the right half of the title bar", || glyphs(found))
}

fn glyphs(found: Frame) -> Result<[Rect; 3], String> {
    let middle = found.client.centre();
    x11::output(
        "xdotool",
        &[
            "mousemove",
            "--sync",
            &(middle.0.round() as i64).to_string(),
            &(middle.1.round() as i64).to_string(),
        ],
    );
    let band = Rect {
        x: found.client.x,
        y: found.client.y - found.top,
        width: found.client.width,
        height: found.top,
    };
    let capture = Capture::of(band);
    let rows = EDGE..(band.height as usize).saturating_sub(EDGE);
    let columns = EDGE..(band.width as usize).saturating_sub(EDGE);
    let mut counts = HashMap::new();
    for y in rows.clone() {
        for x in columns.clone() {
            *counts.entry(capture.pixel(x, y)).or_insert(0_usize) += 1;
        }
    }
    let background = counts.into_iter().max_by_key(|(_, count)| *count).map(|(pixel, _)| pixel).unwrap_or_default();
    let mut clusters: Vec<(usize, usize)> = Vec::new();
    for x in columns.filter(|x| rows.clone().any(|y| distance(capture.pixel(*x, y), background) > INK)) {
        match clusters.last_mut() {
            Some((_, end)) if x <= *end + GAP + 1 => *end = x,
            _ => clusters.push((x, x)),
        }
    }
    let right: Vec<Rect> = clusters
        .iter()
        .filter(|(start, _)| *start as f64 > band.width / 2.0)
        .map(|(start, end)| Rect {
            x: band.x + *start as f64,
            y: band.y,
            width: (end - start + 1) as f64,
            height: band.height,
        })
        .collect();
    right
        .try_into()
        .map_err(|right| format!("the title bar {band:?} shows {right:?} in its right half, glyph columns {clusters:?}"))
}

struct Atspi(Connection);

type Node = (String, OwnedObjectPath);

impl Atspi {
    fn connect() -> Atspi {
        let address: String = session_bus()
            .call_method(Some("org.a11y.Bus"), "/org/a11y/bus", Some("org.a11y.Bus"), "GetAddress", &())
            .and_then(|reply| reply.body().deserialize())
            .unwrap_or_else(|error| panic!("the session bus has no accessibility bus: {error}"));
        Atspi(
            zbus::blocking::connection::Builder::address(address.as_str())
                .and_then(|builder| builder.method_timeout(Duration::from_secs(5)).build())
                .unwrap_or_else(|error| panic!("the accessibility bus at {address} does not connect: {error}")),
        )
    }

    fn call<T: serde::de::DeserializeOwned + zbus::zvariant::Type>(
        &self,
        (bus, path): &Node,
        interface: &str,
        method: &str,
        body: &(impl serde::Serialize + zbus::zvariant::DynamicType),
    ) -> Result<T, String> {
        self.0
            .call_method(Some(bus.as_str()), path, Some(interface), method, body)
            .and_then(|reply| reply.body().deserialize())
            .map_err(|error| format!("{interface}.{method} on {bus} {path}: {error}"))
    }

    fn children(&self, node: &Node) -> Vec<Node> {
        self.call(node, "org.a11y.atspi.Accessible", "GetChildren", &()).unwrap_or_default()
    }

    fn name(&self, node: &Node) -> String {
        self.call::<OwnedValue>(node, "org.freedesktop.DBus.Properties", "Get", &("org.a11y.atspi.Accessible", "Name"))
            .ok()
            .and_then(|value| String::try_from(value).ok())
            .unwrap_or_default()
    }

    fn frame(&self) -> Result<Node, String> {
        let root = (
            "org.a11y.atspi.Registry".to_owned(),
            OwnedObjectPath::try_from("/org/a11y/atspi/accessible/root").unwrap_or_else(|error| panic!("{error}")),
        );
        let apps = self.children(&root);
        let names: Vec<String> = apps.iter().map(|app| self.name(app)).collect();
        apps.iter()
            .zip(&names)
            .filter(|(_, name)| name.as_str() == "mutter-x11-frames")
            .flat_map(|(app, _)| self.children(app))
            .find(|frame| self.name(frame) == TITLE)
            .ok_or_else(|| format!("the accessibility registry lists {names:?} and no frame named {TITLE} in mutter-x11-frames"))
    }

    fn actions(&self, frame: &Node) -> Vec<String> {
        self.call::<Vec<(String, String, String)>>(frame, "org.a11y.atspi.Action", "GetActions", &())
            .unwrap_or_else(|error| panic!("the frame lists no actions: {error}"))
            .into_iter()
            .map(|(name, _, _)| name)
            .collect()
    }

    fn states(&self, frame: &Node) -> u64 {
        self.call::<Vec<u32>>(frame, "org.a11y.atspi.Accessible", "GetState", &())
            .unwrap_or_else(|error| panic!("the frame has no state: {error}"))
            .iter()
            .rev()
            .fold(0, |states, word| states << 32 | u64::from(*word))
    }

    fn act(&self, name: &str) {
        let frame = poll("accessible frame", || self.frame());
        let index = self
            .actions(&frame)
            .iter()
            .position(|action| action == name)
            .unwrap_or_else(|| panic!("the frame has no action {name}"));
        let done: bool = self
            .call(&frame, "org.a11y.atspi.Action", "DoAction", &(i32::try_from(index).unwrap_or_default(),))
            .unwrap_or_else(|error| panic!("the frame does not run {name}: {error}"));
        assert!(done, "the frame refuses {name}");
    }
}

fn activate(shell: &Shell) {
    let client = x11::client(shell.pid()).unwrap_or_else(|| panic!("the window has no client"));
    x11::output("xdotool", &["windowactivate", "--sync", &client.to_string()]);
}

fn unminimize(shell: &mut Shell) {
    activate(shell);
    shell.until("a window restored by _NET_ACTIVE_WINDOW", |window| !window.miniaturized && window.visible);
    shell.reset();
}

fn each_frame_action_works_through_atspi(shell: &mut Shell) {
    let atspi = Atspi::connect();
    let frame = poll("accessible frame", || atspi.frame());
    let actions = atspi.actions(&frame);
    let states = atspi.states(&frame);
    eprintln!("accessible frame {frame:?} with actions {actions:?} and states {states:#x}");
    assert!(states & SENSITIVE != 0, "the accessible frame is not sensitive: {states:#x}");
    let mut window: Vec<&str> = actions.iter().map(String::as_str).filter(|action| action.starts_with("window.")).collect();
    window.sort_unstable();
    assert_eq!(window, FRAME_ACTIONS, "the frame offers other window actions");

    atspi.act("window.minimize");
    shell.until("a minimized window after window.minimize", |window| window.miniaturized);
    unminimize(shell);

    atspi.act("window.toggle-maximized");
    shell.until("a maximized window after window.toggle-maximized", |window| window.zoomed);
    atspi.act("window.toggle-maximized");
    shell.until("a restored window after a second window.toggle-maximized", |window| {
        !window.zoomed && window.visible
    });
    shell.reset();

    shell.closes_to_hidden(|_| atspi.act("window.close"));
}

fn each_title_bar_button_works(shell: &mut Shell, inner: Rect) {
    let found = framed(shell, "a framed client before minimize", |frame| frame.client.near(inner));
    x11::click(buttons(found)[0].centre());
    shell.until("a minimized window after a click on minimize", |window| window.miniaturized);
    unminimize(shell);

    let found = framed(shell, "a framed client before maximize", |frame| frame.client.near(inner));
    x11::click(buttons(found)[1].centre());
    shell.until("a maximized window after a click on maximize", |window| window.zoomed);
    let client = x11::client(shell.pid()).unwrap_or_else(|| panic!("the maximized window has no client"));
    let states = x11::states(client);
    assert!(
        states.contains("_NET_WM_STATE_MAXIMIZED_VERT") && states.contains("_NET_WM_STATE_MAXIMIZED_HORZ"),
        "the window manager does not record the maximized state: {states}"
    );
    let maximized = framed(shell, "a maximized frame", |frame| !frame.client.near(inner));
    x11::click(buttons(maximized)[1].centre());
    shell.until("a restored window after a second click on maximize", |window| !window.zoomed && window.visible);
    shell.reset();

    let found = framed(shell, "a framed client before close", |frame| frame.client.near(inner));
    let close = buttons(found)[2].centre();
    shell.closes_to_hidden(|_| x11::click(close));
}

fn minimum_width() -> f64 {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap_or_else(|error| panic!("tauri.conf.json is no JSON: {error}"));
    config["app"]["windows"][0]["minWidth"]
        .as_f64()
        .unwrap_or_else(|| panic!("the main window in tauri.conf.json has no minWidth"))
}

fn tile_left(desktop: Desktop, shell: &Shell) {
    activate(shell);
    match desktop {
        Desktop::Gnome => {
            x11::output("xdotool", &["key", "--clearmodifiers", "super+Left"]);
        }
        Desktop::Kde => {
            session_bus()
                .call_method(
                    Some("org.kde.kglobalaccel"),
                    "/component/kwin",
                    Some("org.kde.kglobalaccel.Component"),
                    "invokeShortcut",
                    &("Window Quick Tile Left",),
                )
                .unwrap_or_else(|error| panic!("KWin does not take its quick tile shortcut: {error}"));
        }
    }
}

fn the_window_tiles_to_the_left_half_and_back(desktop: Desktop, shell: &mut Shell, inner: Rect) {
    let window = shell.state();
    let area = window.screens.first().copied().unwrap_or_else(|| panic!("the window reports no screen"));
    let minimum = minimum_width() * window.scale;
    assert!(
        area.width / 2.0 >= minimum,
        "half the work area {area:?} is narrower than the window's minimum width {minimum}, and Mutter tiles no window side by side there"
    );
    tile_left(desktop, shell);
    let tiled = framed(shell, "a frame tiled to the left half of the work area", |frame| {
        (frame.outer.x - area.x).abs() <= SNAP
            && (frame.outer.y - area.y).abs() <= SNAP
            && (frame.outer.width - area.width / 2.0).abs() <= SNAP
            && (frame.outer.bottom() - area.bottom()).abs() <= SNAP
    });
    eprintln!("tiled frame {tiled:?} in the work area {area:?}");
    shell.until("the client of the tiled frame, unmaximized", |window| {
        !window.zoomed && window.visible && window.inner.is_some_and(|inner| inner.near(tiled.client))
    });
    let header = closed_header(shell);
    the_page_fills_the_client_area_from_its_top(shell, &header);
    tile_left(desktop, shell);
    framed(shell, "the frame back at its place after a second left tiling", |frame| {
        frame.client.near(inner)
    });
    shell.until("the client back at its size after a second left tiling", |window| {
        window.inner.is_some_and(|client| client.near(inner))
    });
}

fn session(desktop: Desktop) {
    let _one = ONE_SESSION.lock().unwrap_or_else(PoisonError::into_inner);
    let _compositor = compositor(desktop);
    let mut shell = Shell::start();
    let header = closed_header(&mut shell);
    let inner = shell.state().inner();
    let found = framed(&shell, "a framed client", |frame| frame.client.near(inner));
    eprintln!(
        "{} frame {:?}, client {:?}, title band {}",
        desktop.manager(),
        found.outer,
        found.client,
        found.top
    );
    assert!(found.top > 0.0, "the frame has no title bar: {found:?}");
    the_pointer_reaches_the_page_at_the_client_origin(&mut shell, &header, found.client);
    the_page_fills_the_client_area_from_its_top(&mut shell, &header);

    let allowed = allowed(shell.pid());
    eprintln!("{} allows {allowed:?}", desktop.manager());
    for control in CONTROLS {
        assert!(
            allowed.iter().any(|atom| atom == control),
            "{} does not allow {control}: {allowed:?}",
            desktop.manager()
        );
    }

    if let Desktop::Gnome = desktop {
        each_frame_action_works_through_atspi(&mut shell);
    }
    each_title_bar_button_works(&mut shell, inner);
    the_window_tiles_to_the_left_half_and_back(desktop, &mut shell, inner);
}

#[test]
fn mutter_draws_its_title_bar_above_the_webview_and_each_action_works_through_atspi_its_buttons_and_tiling() {
    session(Desktop::Gnome);
}

#[test]
fn kwin_draws_its_title_bar_above_the_webview_and_each_button_and_quick_tiling_works() {
    session(Desktop::Kde);
}

struct Hand(Proxy<'static>);

impl Hand {
    fn new() -> Hand {
        let session = || {
            let connection = session_bus();
            let path: OwnedObjectPath = Proxy::new(&connection, REMOTE, "/org/gnome/Mutter/RemoteDesktop", REMOTE)?.call("CreateSession", &())?;
            let session = Proxy::new_owned(connection, REMOTE, path, format!("{REMOTE}.Session"))?;
            session.call_method("Start", &())?;
            zbus::Result::Ok(session)
        };
        Hand(session().unwrap_or_else(|error| panic!("GNOME Shell takes no input from the test: {error}")))
    }

    fn does(&self, method: &str, body: &(impl serde::Serialize + zbus::zvariant::DynamicType)) {
        self.0
            .call_method(method, body)
            .unwrap_or_else(|error| panic!("GNOME Shell refuses {method}: {error}"));
        std::thread::sleep(Duration::from_millis(50));
    }

    fn click(&self, (x, y): (f64, f64)) {
        self.does("NotifyPointerMotionRelative", &(-5000.0, -5000.0));
        self.does("NotifyPointerMotionRelative", &(x, y));
        self.does("NotifyPointerButton", &(LEFT_BUTTON, true));
        self.does("NotifyPointerButton", &(LEFT_BUTTON, false));
    }

    fn key(&self, code: u32) {
        self.does("NotifyKeyboardKeycode", &(code, true));
        self.does("NotifyKeyboardKeycode", &(code, false));
    }
}

struct Other(Child);

impl Drop for Other {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Other {
    fn start() -> Other {
        let mut child = std::env::current_exe()
            .and_then(|test| {
                Command::new(test)
                    .args(["--exact", "the_window_of_another_program", "--ignored", "--nocapture"])
                    .stdout(Stdio::piped())
                    .spawn()
            })
            .unwrap_or_else(|error| panic!("the other program does not start: {error}"));
        let output = child.stdout.take().unwrap_or_else(|| panic!("the other program has no output"));
        let other = Other(child);
        let shown = BufReader::new(output).lines().map_while(Result::ok).any(|line| line.contains(IN_FRONT));
        assert!(shown, "the other program ended without a window in front");
        other
    }
}

#[test]
#[ignore = "the other test starts it as a program of its own"]
fn the_window_of_another_program() {
    gtk::init().unwrap_or_else(|error| panic!("the other program has no display: {error}"));
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.add(&gtk::Entry::new());
    window.connect_is_active_notify(|window| {
        if window.is_active() {
            let _ = writeln!(std::io::stdout(), "{IN_FRONT}");
        }
    });
    window.maximize();
    window.show_all();
    gtk::main();
}

fn focused(shell: &mut Shell, wanted: bool) -> Result<(), String> {
    let window: serde_json::Value = shell.answer("state", "state");
    if window["focused"] == wanted { Ok(()) } else { Err(window.to_string()) }
}

#[test]
fn a_press_on_a_notification_brings_the_window_to_the_front_from_behind_another_one_and_from_hidden() {
    let _one = ONE_SESSION.lock().unwrap_or_else(PoisonError::into_inner);
    let hand = Hand::new();
    let mut shell = Shell::launch();
    shell.wait_for(WITHIN, "a first report of the engine", |seen| {
        seen.iter().any(|line| line == "accounts in need 0")
    });

    for (account, hidden) in [("behind", false), ("hidden", true)] {
        shell.send("focus");
        poll("window in front at first", || {
            hand.key(ESCAPE);
            focused(&mut shell, true)
        });
        if hidden {
            shell.send("hide");
            shell.until("a hidden window", |window| !window.visible);
        }
        let _other = Other::start();
        hand.click(BELOW_THE_BANNER);
        hand.key(A);
        poll("other program in front", || focused(&mut shell, false));

        shell.send(&format!("need {account}=Work"));
        let page = format!("shown /accounts/{account}");
        let opened = || shell.seen().iter().any(|line| line.starts_with(&page));
        poll("page from the notification", || {
            hand.click(BANNER);
            let answered = Instant::now() + Duration::from_secs(2);
            while Instant::now() < answered && !opened() {
                std::thread::sleep(Duration::from_millis(20));
            }
            if opened() { Ok(()) } else { Err(shell.seen().join(", ")) }
        });
        poll(&format!("window in front from {account}"), || focused(&mut shell, true));
        shell.send("need");
    }
}
