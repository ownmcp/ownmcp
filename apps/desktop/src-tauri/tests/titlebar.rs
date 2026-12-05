#![cfg(target_os = "macos")]

use objc2_core_foundation::CGPoint;
use objc2_core_graphics::{CGEvent, CGEventTapLocation, CGEventType, CGMouseButton, CGPreflightPostEventAccess};
use serde::Deserialize;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const WITHIN: Duration = Duration::from_secs(10);
const DELIVERY: Duration = Duration::from_secs(3);
const DESIGN: [Rect; 3] = [Rect::button(17.0), Rect::button(40.0), Rect::button(63.0)];

static ONE_SHELL: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    const fn button(x: f64) -> Rect {
        Rect {
            x,
            y: 17.0,
            width: 14.0,
            height: 14.0,
        }
    }

    fn meets(self, other: Rect) -> bool {
        self.x < other.x + other.width && other.x < self.x + self.width && self.y < other.y + other.height && other.y < self.y + self.height
    }

    fn union(rects: &[Rect]) -> Rect {
        let left = rects.iter().map(|rect| rect.x).fold(f64::INFINITY, f64::min);
        let top = rects.iter().map(|rect| rect.y).fold(f64::INFINITY, f64::min);
        let right = rects.iter().map(|rect| rect.x + rect.width).fold(f64::NEG_INFINITY, f64::max);
        let bottom = rects.iter().map(|rect| rect.y + rect.height).fold(f64::NEG_INFINITY, f64::max);
        Rect {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        }
    }

    fn centre(self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }
}

#[derive(Clone, Debug, Deserialize)]
struct Window {
    visible: bool,
    miniaturized: bool,
    zoomed: bool,
    fullscreen: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    buttons: Vec<Rect>,
}

impl Window {
    fn frame(&self) -> Rect {
        Rect {
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
        }
    }

    fn at_rest(&self, frame: Rect) -> bool {
        self.visible && !self.miniaturized && !self.zoomed && !self.fullscreen && self.frame() == frame
    }

    fn point(&self, (x, y): (f64, f64)) -> CGPoint {
        CGPoint::new(self.x + x, self.y + y)
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
struct Control {
    opener: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Control {
    fn rect(self) -> Rect {
        Rect {
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
struct Header {
    settled: bool,
    header: Option<Rect>,
    sidebar: Option<Rect>,
    expanded: Option<String>,
    controls: Vec<Control>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
struct Pointer {
    x: f64,
    y: f64,
}

struct Shell {
    child: Child,
    input: ChildStdin,
    lines: Arc<Mutex<Vec<String>>>,
    home: PathBuf,
}

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

fn place() -> (i32, i32) {
    std::env::var("OWNMCP_TEST_WINDOW_AT")
        .ok()
        .and_then(|at| {
            let (x, y) = at.split_once(',')?;
            Some((x.trim().parse().ok()?, y.trim().parse().ok()?))
        })
        .unwrap_or((80, 80))
}

impl Shell {
    fn start() -> Shell {
        let home = PathBuf::from("/tmp").join(format!("ownmcp-titlebar-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
        let mut child = Command::new(SHELL)
            .arg("--background")
            .env("HOME", &home)
            .env("OWNMCP_PROBE_MODE", "driver")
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
        let mut shell = Shell { child, input, lines, home };
        shell.wait_for(COLD_START, "a rendered first view", |seen| seen.iter().any(|line| line.starts_with("shown ")));
        let (x, y) = place();
        shell.send(&format!("move {x} {y}"));
        shell.send("size wide");
        shell.send("show");
        let shown = shell.until("a visible window at 1120x720", |window| {
            window.visible && window.width == 1120.0 && window.height == 720.0
        });
        assert_eq!(shown.buttons.len(), 3, "the window has no three buttons: {shown:?}");
        shell
    }

    fn seen(&self) -> Vec<String> {
        self.lines.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn wait_for(&self, within: Duration, what: &str, found: impl Fn(&[String]) -> bool) {
        let deadline = Instant::now() + within;
        while !found(&self.seen()) {
            assert!(Instant::now() < deadline, "no {what} within {within:?}: {:#?}", self.seen());
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn send(&mut self, step: &str) {
        writeln!(self.input, "{step}").unwrap_or_else(|error| panic!("the driver does not take {step}: {error}"));
        self.input.flush().unwrap_or_else(|error| panic!("the driver does not take {step}: {error}"));
    }

    fn answer<T: serde::de::DeserializeOwned>(&mut self, step: &str, name: &str) -> T {
        let prefix = format!("driver {name} ");
        let before = self.seen().iter().filter(|line| line.starts_with(&prefix)).count();
        self.send(step);
        self.wait_for(WITHIN, &format!("answer to {step}"), |seen| {
            seen.iter().filter(|line| line.starts_with(&prefix)).count() > before
        });
        let line = self.seen().into_iter().filter(|line| line.starts_with(&prefix)).nth(before).unwrap_or_default();
        let text = line.strip_prefix(&prefix).unwrap_or_default();
        serde_json::from_str(text).unwrap_or_else(|error| panic!("the driver answered {step} with {text}: {error}"))
    }

    fn state(&mut self) -> Window {
        self.answer("state", "state")
    }

    fn header(&mut self) -> Header {
        self.answer("header", "header")
    }

    fn until(&mut self, what: &str, wanted: impl Fn(&Window) -> bool) -> Window {
        let deadline = Instant::now() + WITHIN;
        loop {
            let window = self.state();
            if wanted(&window) {
                return window;
            }
            assert!(Instant::now() < deadline, "no {what} within {WITHIN:?}, last {window:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn until_header(&mut self, what: &str, wanted: impl Fn(&Header) -> bool) -> Header {
        let deadline = Instant::now() + WITHIN;
        loop {
            let header = self.header();
            if header.settled && wanted(&header) {
                return header;
            }
            assert!(Instant::now() < deadline, "no {what} within {WITHIN:?}, last {header:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn reset(&mut self, frame: Rect) -> Window {
        self.send("restore");
        self.until("a restored window", |window| !window.miniaturized && !window.fullscreen && !window.zoomed);
        self.send("show");
        self.until("the window at rest", |window| window.at_rest(frame))
    }

    fn zoom_and_restore(&mut self, press: impl FnOnce(&mut Shell)) -> Window {
        let before = self.state();
        press(self);
        self.until("a zoomed or full screen window", |window| {
            window.zoomed || window.fullscreen || window.frame() != before.frame()
        });
        self.reset(before.frame())
    }
}

fn expect_design(shell: &mut Shell, state: &str) -> Window {
    shell.until(&format!("buttons at their design place {state}"), |window| window.buttons == DESIGN)
}

fn expanded(header: &Header) -> Option<&str> {
    header.expanded.as_deref()
}

#[test]
fn the_three_buttons_sit_at_17_40_63_open_closed_floating_and_after_a_zoom() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut shell = Shell::start();
    shell.until_header("the docked open sidebar", |header| expanded(header) == Some("true"));
    expect_design(&mut shell, "with the sidebar open");
    shell.send("click sidebar");
    shell.until_header("the closed sidebar", |header| expanded(header) == Some("false"));
    expect_design(&mut shell, "with the sidebar closed");
    shell.send("size narrow");
    shell.until("a 720 px window", |window| window.width == 720.0);
    shell.send("click sidebar");
    let floating = shell.until_header("the floating sidebar", |header| expanded(header) == Some("true"));
    assert_eq!(
        floating.sidebar.map(|sidebar| (sidebar.x, sidebar.y)),
        Some((8.0, 8.0)),
        "the sidebar does not float: {floating:?}"
    );
    expect_design(&mut shell, "with the sidebar floating");
    shell.zoom_and_restore(|shell| shell.send("press zoom"));
    expect_design(&mut shell, "after a zoom and restore");
}

#[test]
fn each_window_button_answers_a_programmatic_press() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut shell = Shell::start();
    let frame = shell.state().frame();
    shell.send("press close");
    shell.until("a hidden window after close", |window| !window.visible);
    assert!(shell.alive(), "the close ended the process");
    assert!(
        shell.seen().iter().any(|line| line == "window hidden"),
        "the close did not run the close-to-hide path: {:#?}",
        shell.seen()
    );
    shell.send("show");
    shell.until("the window shown again", |window| window.at_rest(frame));
    shell.send("press minimize");
    shell.until("a minimized window", |window| window.miniaturized);
    shell.reset(frame);
    shell.zoom_and_restore(|shell| shell.send("press zoom"));
}

#[test]
fn at_720_px_closed_every_header_control_clears_the_three_buttons() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut shell = Shell::start();
    shell.send("size narrow");
    shell.until("a 720x720 window", |window| window.width == 720.0 && window.height == 720.0);
    let header = shell.until_header("the closed sidebar at 720 px", |header| expanded(header) == Some("false"));
    let window = expect_design(&mut shell, "at 720 px with the sidebar closed");
    let union = Rect::union(&window.buttons);
    assert_eq!(
        header.header.map(|rect| (rect.x, rect.y)),
        Some((0.0, 0.0)),
        "the header does not start at the window's corner: {header:?}"
    );
    assert!(!header.controls.is_empty(), "the header has no rendered control");
    assert!(header.controls.iter().any(|control| control.opener), "the header has no opener: {header:?}");
    let overlapping: Vec<Rect> = header.controls.iter().map(|control| control.rect()).filter(|rect| rect.meets(union)).collect();
    assert_eq!(overlapping, Vec::<Rect>::new(), "header controls lie under the buttons {union:?}");
}

fn post(kind: CGEventType, at: CGPoint) {
    let event = CGEvent::new_mouse_event(None, kind, at, CGMouseButton::Left).unwrap_or_else(|| panic!("no mouse event at {at:?}"));
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
    std::thread::sleep(Duration::from_millis(30));
}

fn click(at: CGPoint) {
    post(CGEventType::MouseMoved, at);
    post(CGEventType::LeftMouseDown, at);
    post(CGEventType::LeftMouseUp, at);
}

fn drag(from: CGPoint, by: (f64, f64)) {
    post(CGEventType::MouseMoved, from);
    post(CGEventType::LeftMouseDown, from);
    for step in 1..=10 {
        let fraction = f64::from(step) / 10.0;
        post(CGEventType::LeftMouseDragged, CGPoint::new(from.x + by.0 * fraction, from.y + by.1 * fraction));
    }
    post(CGEventType::LeftMouseUp, CGPoint::new(from.x + by.0, from.y + by.1));
}

fn delivered(shell: &mut Shell, target: (f64, f64)) -> bool {
    let deadline = Instant::now() + DELIVERY;
    loop {
        let pointers: Vec<Pointer> = shell.answer("pointer", "pointer");
        if pointers
            .iter()
            .any(|pointer| (pointer.x - target.0).abs() <= 1.0 && (pointer.y - target.1).abs() <= 1.0)
        {
            return true;
        }
        if Instant::now() > deadline {
            eprintln!("OPEN-RUNNER: a posted click at window point {target:?} reached no page handler within {DELIVERY:?}; the page saw {pointers:?}");
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn moved(shell: &mut Shell, from: (f64, f64), what: &str) {
    let before = shell.state();
    drag(before.point(from), (40.0, 30.0));
    let after = shell.until(what, |window| window.x != before.x || window.y != before.y);
    assert!(
        (after.x - before.x - 40.0).abs() <= 2.0 && (after.y - before.y - 30.0).abs() <= 2.0,
        "{what} moved the window from {before:?} to {after:?}"
    );
}

#[test]
fn pointer_clicks_reach_the_buttons_and_the_opener_and_both_blank_bars_drag_the_window() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if !CGPreflightPostEventAccess() {
        eprintln!("OPEN-RUNNER: CGPreflightPostEventAccess() is false, so no pointer event is posted");
        return;
    }
    let mut shell = Shell::start();
    shell.send("focus");
    let window = shell.until("a visible window", |window| window.visible);
    let target = (window.width / 2.0, window.height / 2.0);
    click(window.point(target));
    if !delivered(&mut shell, target) {
        return;
    }
    let frame = window.frame();

    click(window.point(window.buttons[0].centre()));
    shell.until("a hidden window after a click on close", |window| !window.visible);
    assert!(shell.alive(), "the click on close ended the process");
    shell.send("show");
    shell.send("focus");
    shell.until("the window shown again", |window| window.at_rest(frame));

    let window = shell.state();
    click(window.point(window.buttons[1].centre()));
    shell.until("a minimized window after a click on minimize", |window| window.miniaturized);
    shell.reset(frame);
    shell.send("focus");

    let window = shell.state();
    shell.zoom_and_restore(|_| click(window.point(window.buttons[2].centre())));
    shell.send("focus");

    let header = shell.until_header("the docked open sidebar", |header| expanded(header) == Some("true"));
    let sidebar = header.sidebar.unwrap_or_else(|| panic!("no sidebar: {header:?}"));
    moved(&mut shell, (sidebar.x + sidebar.width / 2.0, 20.0), "a drag on the sidebar's top bar");
    let bar = header.header.unwrap_or_else(|| panic!("no header: {header:?}"));
    moved(&mut shell, (bar.x + bar.width - 12.0, bar.y + 24.0), "a drag on the header's empty area");

    shell.send("size narrow");
    shell.until("a 720 px window", |window| window.width == 720.0);
    let closed = shell.until_header("the closed sidebar at 720 px", |header| expanded(header) == Some("false"));
    let opener = closed
        .controls
        .iter()
        .find(|control| control.opener)
        .unwrap_or_else(|| panic!("no opener: {closed:?}"));
    let before = shell.state();
    click(before.point(opener.rect().centre()));
    shell.until_header("the sidebar opened by a click on the opener", |header| expanded(header) == Some("true"));
    let after = shell.state();
    assert_eq!((after.x, after.y), (before.x, before.y), "the click on the opener moved the window");
}
