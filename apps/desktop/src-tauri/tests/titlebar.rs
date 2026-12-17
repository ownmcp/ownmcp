#![cfg(target_os = "macos")]

use objc2_core_foundation::CGPoint;
use objc2_core_graphics::{CGEvent, CGEventField, CGEventTapLocation, CGEventType, CGMouseButton, CGPreflightPostEventAccess};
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
const WIDE: (f64, f64) = (1120.0, 720.0);
const NARROW: f64 = 600.0;
const MARGIN: f64 = 24.0;
const DRAG: (f64, f64) = (40.0, 30.0);

static ONE_SHELL: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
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

    fn holds(self, (x, y): (f64, f64)) -> bool {
        self.x <= x && x < self.x + self.width && self.y <= y && y < self.y + self.height
    }

    fn encloses(self, other: Rect) -> bool {
        self.x <= other.x && self.y <= other.y && other.x + other.width <= self.x + self.width && other.y + other.height <= self.y + self.height
    }
}

#[derive(Clone, Debug, Deserialize)]
struct Window {
    visible: bool,
    miniaturized: bool,
    zoomed: bool,
    fullscreen: bool,
    key: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    buttons: Vec<Rect>,
    screens: Vec<Rect>,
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

    fn poised(&self, frame: Rect) -> bool {
        self.at_rest(frame) && self.key && self.buttons == DESIGN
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

#[derive(Clone, Copy, Debug, Deserialize)]
struct Viewport {
    width: f64,
    height: f64,
}

#[derive(Clone, Debug, Deserialize)]
struct Header {
    settled: bool,
    viewport: Viewport,
    header: Option<Rect>,
    content: Option<Rect>,
    sidebar: Option<Rect>,
    expanded: Option<String>,
    mode: Option<String>,
    controls: Vec<Control>,
}

impl Header {
    fn fills(&self, window: &Window) -> bool {
        self.settled && self.viewport.width == window.width && self.viewport.height == window.height
    }
}

#[derive(Clone, Debug, Deserialize)]
struct Hit {
    target: Option<String>,
    drag: bool,
}

#[derive(Clone, Debug, Deserialize)]
struct Click {
    kind: String,
    target: Option<String>,
    x: f64,
    y: f64,
    button: i64,
    detail: i64,
    trusted: bool,
    focused: bool,
}

impl Click {
    fn single_left_on(&self, target: &str, (x, y): (f64, f64)) -> bool {
        self.kind == "click"
            && self.target.as_deref() == Some(target)
            && self.button == 0
            && self.detail == 1
            && self.trusted
            && (self.x - x).abs() <= 1.0
            && (self.y - y).abs() <= 1.0
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct Room {
    screen: Rect,
    at: (f64, f64),
}

impl Room {
    fn on(screens: &[Rect]) -> Room {
        let asked = requested();
        let screen = asked
            .and_then(|at| screens.iter().copied().find(|screen| screen.holds(at)))
            .or_else(|| screens.first().copied())
            .unwrap_or_else(|| panic!("no screen holds the test window: asked {asked:?}, screens {screens:?}"));
        let room = Room {
            screen,
            at: asked.unwrap_or((screen.x + MARGIN, screen.y + MARGIN)),
        };
        assert!(
            room.holds(room.wide()),
            "the screen {screen:?} has no room for a {WIDE:?} window and both drags at {:?}",
            room.at
        );
        room
    }

    fn frame(self, width: f64) -> Rect {
        Rect {
            x: self.at.0,
            y: self.at.1,
            width,
            height: WIDE.1,
        }
    }

    fn wide(self) -> Rect {
        self.frame(WIDE.0)
    }

    fn narrow(self) -> Rect {
        self.frame(NARROW)
    }

    fn holds(self, frame: Rect) -> bool {
        self.screen.encloses(Rect {
            width: frame.width + DRAG.0,
            height: frame.height + DRAG.1,
            ..frame
        })
    }
}

struct Shell {
    child: Child,
    input: ChildStdin,
    lines: Arc<Mutex<Vec<String>>>,
    home: PathBuf,
    room: Room,
}

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

fn requested() -> Option<(f64, f64)> {
    std::env::var("OWNMCP_TEST_WINDOW_AT").ok().and_then(|at| {
        let (x, y) = at.split_once(',')?;
        Some((x.trim().parse().ok()?, y.trim().parse().ok()?))
    })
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
        let mut shell = Shell {
            child,
            input,
            lines,
            home,
            room: Room::default(),
        };
        shell.wait_for(COLD_START, "a rendered first view", |seen| seen.iter().any(|line| line.starts_with("shown ")));
        shell.room = Room::on(&shell.state().screens);
        let frame = shell.room.wide();
        shell.place(frame);
        shell.send("show");
        let shown = shell.until(&format!("a visible window placed at {frame:?}"), |window| window.at_rest(frame));
        assert!(
            shell.room.holds(shown.frame()),
            "the window {shown:?} and its drag room leave the screen {:?}",
            shell.room.screen
        );
        assert_eq!(shown.buttons.len(), 3, "the window has no three buttons: {shown:?}");
        shell
    }

    fn place(&mut self, frame: Rect) {
        self.send(&format!("move {} {}", frame.x, frame.y));
        self.send(&format!("size {} {}", frame.width, frame.height));
    }

    fn narrow(&mut self) -> Rect {
        let frame = self.room.narrow();
        self.place(frame);
        self.until(&format!("a narrow window at {frame:?}"), |window| window.at_rest(frame));
        frame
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

    fn clicks(&mut self) -> Vec<Click> {
        self.answer("clicks", "clicks")
    }

    fn drags(&mut self) -> u32 {
        self.answer("drags", "drags")
    }

    fn grab(&mut self, window: &Window, at: CGPoint, what: &str) {
        let started = self.drags();
        hold(at);
        let deadline = Instant::now() + WITHIN;
        while self.drags() == started {
            assert!(Instant::now() < deadline, "{what} started no window drag from {at:?} within {WITHIN:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
        let held = self.state();
        assert_eq!(held.frame(), window.frame(), "{what} moved the window before the pointer moved");
    }

    fn hit(&mut self, (x, y): (f64, f64)) -> Hit {
        self.answer(&format!("hit {x:.0} {y:.0}"), "hit")
    }

    fn poised(&mut self, frame: Rect, what: &str, wanted: impl Fn(&Header) -> bool) -> (Window, Header) {
        self.observe(what, |window| window.poised(frame), wanted)
    }

    fn settled(&mut self, frame: Rect, what: &str, wanted: impl Fn(&Header) -> bool) -> (Window, Header) {
        self.observe(what, |window| window.at_rest(frame), wanted)
    }

    fn observe(&mut self, what: &str, ready: impl Fn(&Window) -> bool, wanted: impl Fn(&Header) -> bool) -> (Window, Header) {
        let deadline = Instant::now() + WITHIN;
        loop {
            let window = self.state();
            if ready(&window) {
                let header = self.header();
                let fresh = self.state();
                if header.fills(&fresh) && wanted(&header) && ready(&fresh) {
                    return (fresh, header);
                }
                assert!(Instant::now() < deadline, "no {what} within {WITHIN:?}, last {fresh:?} {header:?}");
            } else {
                assert!(Instant::now() < deadline, "no {what} within {WITHIN:?}, last {window:?}");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn gate(&mut self, frame: Rect) -> Result<(), String> {
        let (window, header) = self.poised(frame, "a key window at rest with its design buttons and a settled page", |header| {
            header.content.is_some()
        });
        let content = header.content.unwrap_or_else(|| panic!("no content: {header:?}"));
        let target = (content.x + content.width / 2.0, content.y + 12.0);
        let hit = self.hit(target);
        assert!(
            hit.target.as_deref() == Some("content") && !hit.drag,
            "the delivery target {target:?} hits {hit:?}, not the page's content outside a drag region: {header:?}"
        );
        let before = self.clicks().len();
        click(window.point(target));
        let deadline = Instant::now() + DELIVERY;
        loop {
            let inputs = self.clicks();
            let fresh = &inputs[before.min(inputs.len())..];
            let completed: Vec<&Click> = fresh.iter().filter(|input| input.kind == "click").collect();
            if let [only] = completed.as_slice()
                && only.single_left_on("content", target)
                && only.focused
            {
                return Ok(());
            }
            if Instant::now() > deadline {
                let after = self.state();
                let evidence = format!(
                    "a posted single left click at window point {target:?} on the content of the key window {window:?} reached the page as {fresh:?} within {DELIVERY:?}, window after {after:?}"
                );
                assert!(
                    fresh.is_empty() && after.poised(frame),
                    "the page saw the posted click, but not as one focused single left click on the content, or the window left its key, design state: {evidence}"
                );
                return Err(evidence);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn regate(&mut self, frame: Rect) {
        if let Err(evidence) = self.gate(frame) {
            panic!("the window lost the delivery it had: {evidence}");
        }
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

fn hides(seen: &[String]) -> usize {
    seen.iter().filter(|line| line.as_str() == "window hidden").count()
}

fn open_docked(shell: &mut Shell, header: &Header) {
    if header.expanded.as_deref() == Some("false") {
        shell.send("click sidebar");
    }
}

fn shows(header: &Header, mode: &str, expanded: &str) -> bool {
    header.mode.as_deref() == Some(mode) && header.expanded.as_deref() == Some(expanded)
}

#[test]
fn the_three_buttons_sit_at_17_40_63_open_closed_floating_and_after_a_zoom() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut shell = Shell::start();
    let frame = shell.room.wide();
    let (_, docked) = shell.settled(frame, "the docked sidebar", |header| header.mode.as_deref() == Some("docked"));
    open_docked(&mut shell, &docked);
    shell.settled(frame, "the docked open sidebar", |header| shows(header, "docked", "true"));
    expect_design(&mut shell, "with the sidebar open");
    shell.send("click sidebar");
    shell.until_header("the closed sidebar", |header| shows(header, "docked", "false"));
    expect_design(&mut shell, "with the sidebar closed");
    let narrow = shell.narrow();
    shell.settled(narrow, "the closed sidebar at the narrow width", |header| shows(header, "floating", "false"));
    shell.send("click sidebar");
    let floating = shell.until_header("the floating sidebar", |header| shows(header, "floating", "true"));
    assert_eq!(
        floating.sidebar.map(|sidebar| (sidebar.x, sidebar.y)),
        Some((8.0, 8.0)),
        "the floating sidebar does not stand 8 px inside the window's corner: {floating:?}"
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
    let hidden = hides(&shell.seen());
    shell.send("press close");
    shell.until("a hidden window after close", |window| !window.visible);
    assert!(shell.alive(), "the close ended the process");
    shell.wait_for(WITHIN, "a new window hidden marker after the close", |seen| hides(seen) > hidden);
    shell.send("show");
    shell.until("the window shown again", |window| window.at_rest(frame));
    shell.send("press minimize");
    shell.until("a minimized window", |window| window.miniaturized);
    shell.reset(frame);
    shell.zoom_and_restore(|shell| shell.send("press zoom"));
}

#[test]
fn at_600_px_closed_every_header_control_clears_the_three_buttons() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut shell = Shell::start();
    let narrow = shell.narrow();
    let (window, header) = shell.observe(
        "the closed sidebar at 600 px with the buttons at their design place",
        |window| window.at_rest(narrow) && window.buttons == DESIGN,
        |header| shows(header, "floating", "false"),
    );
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
    CGEvent::set_integer_value_field(Some(&event), CGEventField::MouseEventClickState, 1);
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
    std::thread::sleep(Duration::from_millis(30));
}

fn click(at: CGPoint) {
    post(CGEventType::MouseMoved, at);
    post(CGEventType::LeftMouseDown, at);
    post(CGEventType::LeftMouseUp, at);
}

fn press(window: &Window, button: usize) {
    click(window.point(window.buttons[button].centre()));
    post(CGEventType::MouseMoved, window.point((window.width / 2.0, window.height / 2.0)));
}

fn hold(at: CGPoint) {
    post(CGEventType::MouseMoved, at);
    post(CGEventType::LeftMouseDown, at);
}

fn pull(from: CGPoint, by: (f64, f64)) {
    for step in 1..=10 {
        let fraction = f64::from(step) / 10.0;
        post(CGEventType::LeftMouseDragged, CGPoint::new(from.x + by.0 * fraction, from.y + by.1 * fraction));
    }
    post(CGEventType::LeftMouseUp, CGPoint::new(from.x + by.0, from.y + by.1));
}

fn drag(from: CGPoint, by: (f64, f64)) {
    hold(from);
    pull(from, by);
}

fn moved(shell: &mut Shell, frame: Rect, from: (f64, f64), what: &str) {
    let before = shell.state();
    let at = before.point(from);
    shell.grab(&before, at, what);
    pull(at, DRAG);
    let (x, y) = (before.x + DRAG.0, before.y + DRAG.1);
    shell.until(&format!("{what} that moves the window from {before:?} to x {x} y {y}"), |window| {
        (window.x - x).abs() <= 2.0 && (window.y - y).abs() <= 2.0
    });
    shell.place(frame);
    shell.until(&format!("the window back at {frame:?}"), |window| window.at_rest(frame));
}

#[test]
fn pointer_clicks_reach_the_buttons_and_the_opener_and_both_blank_bars_drag_the_window() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if !CGPreflightPostEventAccess() {
        eprintln!("OPEN-RUNNER: CGPreflightPostEventAccess() is false, so no pointer event is posted");
        return;
    }
    let mut shell = Shell::start();
    let frame = shell.room.wide();
    shell.send("focus");
    if let Err(evidence) = shell.gate(frame) {
        eprintln!("OPEN-RUNNER: {evidence}");
        return;
    }

    let (window, _) = shell.poised(frame, "the window before a click on close", |_| true);
    press(&window, 0);
    shell.until("a hidden window after a click on close", |window| !window.visible);
    assert!(shell.alive(), "the click on close ended the process");
    shell.send("show");
    shell.send("focus");
    shell.regate(frame);

    let (window, _) = shell.poised(frame, "the window before a click on minimize", |_| true);
    press(&window, 1);
    shell.until("a minimized window after a click on minimize", |window| window.miniaturized);
    shell.reset(frame);
    shell.send("focus");
    shell.regate(frame);

    let (window, _) = shell.poised(frame, "the window before a click on zoom", |_| true);
    shell.zoom_and_restore(|_| press(&window, 2));
    shell.send("focus");
    shell.regate(frame);

    let (_, docked) = shell.poised(frame, "the docked sidebar before a drag", |header| header.mode.as_deref() == Some("docked"));
    open_docked(&mut shell, &docked);
    let (_, header) = shell.poised(frame, "the docked open sidebar before a drag", |header| shows(header, "docked", "true"));
    let sidebar = header.sidebar.unwrap_or_else(|| panic!("no sidebar: {header:?}"));
    moved(&mut shell, frame, (sidebar.x + sidebar.width / 2.0, 20.0), "a drag on the sidebar's top bar");
    let (_, header) = shell.poised(frame, "the docked open sidebar before a drag on the header", |header| {
        shows(header, "docked", "true")
    });
    let bar = header.header.unwrap_or_else(|| panic!("no header: {header:?}"));
    moved(&mut shell, frame, (bar.x + bar.width - 12.0, bar.y + 24.0), "a drag on the header's empty area");

    let narrow = shell.narrow();
    let (before, closed) = shell.poised(narrow, "the closed sidebar at 600 px", |header| shows(header, "floating", "false"));
    let opener = closed
        .controls
        .iter()
        .find(|control| control.opener)
        .unwrap_or_else(|| panic!("no opener: {closed:?}"));
    drag(before.point(opener.rect().centre()), DRAG);
    shell.poised(narrow, "the window in place after a drag from the opener", |header| {
        shows(header, "floating", "false")
    });
    click(before.point(opener.rect().centre()));
    shell.until_header("the sidebar opened by a click on the opener", |header| shows(header, "floating", "true"));
    let after = shell.state();
    assert_eq!(
        (after.x, after.y),
        (before.x, before.y),
        "the drag from the opener or the click on it moved the window"
    );
}
