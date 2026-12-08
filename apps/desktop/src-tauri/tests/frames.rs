#![cfg(any(windows, target_os = "linux"))]

use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const WITHIN: Duration = Duration::from_secs(10);
const WIDE: (f64, f64) = (1120.0, 720.0);
const MARGIN: f64 = 24.0;
const TITLE_ROOM: f64 = 64.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn bottom(self) -> f64 {
        self.y + self.height
    }

    fn near(self, other: Rect) -> bool {
        (self.x - other.x).abs() <= 1.0
            && (self.y - other.y).abs() <= 1.0
            && (self.width - other.width).abs() <= 1.0
            && (self.height - other.height).abs() <= 1.0
    }

    #[cfg(target_os = "linux")]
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
    scale: f64,
    inner: Option<Rect>,
    screens: Vec<Rect>,
}

impl Window {
    fn inner(&self) -> Rect {
        self.inner.unwrap_or_else(|| panic!("the window reports no client area: {self:?}"))
    }

    fn at_rest(&self, frame: Rect) -> bool {
        let inner = self.inner.unwrap_or_default();
        self.visible
            && !self.miniaturized
            && !self.zoomed
            && !self.fullscreen
            && (inner.width - frame.width * self.scale).abs() <= 1.0
            && (inner.height - frame.height * self.scale).abs() <= 1.0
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
    #[cfg(target_os = "linux")]
    content: Option<Rect>,
    expanded: Option<String>,
}

fn fit(window: &Window) -> Rect {
    let screen = window
        .screens
        .first()
        .copied()
        .unwrap_or_else(|| panic!("the window reports no screen: {window:?}"));
    let scale = window.scale;
    let fit = Rect {
        x: (screen.x / scale + MARGIN).floor(),
        y: (screen.y / scale + MARGIN).floor(),
        width: WIDE.0.min(screen.width / scale - 2.0 * MARGIN).floor(),
        height: WIDE.1.min(screen.height / scale - 2.0 * MARGIN - TITLE_ROOM).floor(),
    };
    assert!(
        fit.width >= 720.0 && fit.height >= 480.0,
        "the screen {screen:?} at scale {scale} leaves {fit:?}, below the window's minimum size"
    );
    fit
}

struct Shell {
    child: Child,
    input: ChildStdin,
    lines: Arc<Mutex<Vec<String>>>,
    home: PathBuf,
    frame: Rect,
}

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

impl Shell {
    fn start() -> Shell {
        let home = std::env::temp_dir().join(format!("ownmcp-frames-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
        let mut child = Command::new(SHELL)
            .arg("--background")
            .env("HOME", &home)
            .env("XDG_DATA_HOME", home.join("data"))
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_CACHE_HOME", home.join("cache"))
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
            frame: Rect::default(),
        };
        shell.wait_for(COLD_START, "a rendered first view", |seen| seen.iter().any(|line| line.starts_with("shown ")));
        shell.frame = fit(&shell.state());
        shell.reset();
        shell
    }

    fn pid(&self) -> u32 {
        self.child.id()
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

    fn answer<T: DeserializeOwned>(&mut self, step: &str, name: &str) -> T {
        let prefix = format!("driver {name} ");
        let before = self.seen().iter().filter(|line| line.starts_with(&prefix)).count();
        self.send(step);
        let deadline = Instant::now() + WITHIN;
        while self.seen().iter().filter(|line| line.starts_with(&prefix)).count() <= before {
            assert!(self.alive(), "the shell ended before it answered {step}");
            assert!(Instant::now() < deadline, "no answer to {step} within {WITHIN:?}: {:#?}", self.seen());
            std::thread::sleep(Duration::from_millis(20));
        }
        let line = self.seen().into_iter().filter(|line| line.starts_with(&prefix)).nth(before).unwrap_or_default();
        let text = line.strip_prefix(&prefix).unwrap_or_default();
        serde_json::from_str(text).unwrap_or_else(|error| panic!("the driver answered {step} with {text}: {error}"))
    }

    fn state(&mut self) -> Window {
        self.answer("state", "state")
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

    fn settled_header(&mut self, wanted: impl Fn(&Header) -> bool) -> Header {
        let deadline = Instant::now() + WITHIN;
        loop {
            let header: Header = self.answer("header", "header");
            if header.settled && header.header.is_some() && wanted(&header) {
                return header;
            }
            assert!(Instant::now() < deadline, "no settled header within {WITHIN:?}, last {header:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn hidden(&self) -> usize {
        self.seen().iter().filter(|line| line.as_str() == "window hidden").count()
    }

    fn reset(&mut self) -> Window {
        let frame = self.frame;
        self.send("restore");
        self.until("a restored window", |window| !window.miniaturized && !window.zoomed && !window.fullscreen);
        self.send(&format!("move {} {}", frame.x, frame.y));
        self.send(&format!("size {} {}", frame.width, frame.height));
        self.send("show");
        self.send("focus");
        self.until(&format!("a visible window sized {frame:?}"), |window| window.at_rest(frame))
    }

    fn closes_to_hidden(&mut self, close: impl FnOnce(&mut Shell)) {
        let hidden = self.hidden();
        close(self);
        self.until("a hidden window after close", |window| !window.visible);
        self.wait_for(WITHIN, "a window hidden marker after close", |seen| {
            seen.iter().filter(|line| line.as_str() == "window hidden").count() > hidden
        });
        assert!(self.alive(), "the close ended the process");
        self.reset();
    }
}

fn closed_header(shell: &mut Shell) -> Header {
    if shell.settled_header(|_| true).expanded.as_deref() == Some("true") {
        shell.send("click sidebar");
    }
    shell.settled_header(|header| header.expanded.as_deref() == Some("false"))
}

fn the_page_fills_the_client_area_from_its_top(shell: &mut Shell, header: &Header) -> Rect {
    let window = shell.state();
    let inner = window.inner();
    let top = header.header.unwrap_or_else(|| panic!("the page has no header: {header:?}"));
    assert_eq!((top.x, top.y), (0.0, 0.0), "the header does not start at the page's corner: {header:?}");
    assert!(
        (header.viewport.width * window.scale - inner.width).abs() <= 1.0 && (header.viewport.height * window.scale - inner.height).abs() <= 1.0,
        "the page viewport {:?} at scale {} does not fill the client area {inner:?}",
        header.viewport,
        window.scale
    );
    inner
}

#[cfg(windows)]
mod uia {
    use super::Rect;
    use std::process::{Child, Command, Stdio};
    use windows::Win32::Foundation::RECT;
    use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
    use windows::Win32::System::Variant::VARIANT;
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationCondition, IUIAutomationElement, IUIAutomationInvokePattern, IUIAutomationTreeWalker, TreeScope_Children,
        UIA_ButtonControlTypeId, UIA_CONTROLTYPE_ID, UIA_ControlTypePropertyId, UIA_DocumentControlTypeId, UIA_InvokePatternId, UIA_ProcessIdPropertyId,
        UIA_TitleBarControlTypeId,
    };

    pub const REFERENCE: &str = "ownmcp-reference";
    pub const MINIMIZE: &str = "Minimize";
    pub const MAXIMIZE: &str = "Maximize";
    pub const RESTORE: &str = "Restore";
    pub const CLOSE: &str = "Close";
    const DEPTH: usize = 8;
    const ELEMENTS: usize = 150;

    #[derive(Clone, Debug)]
    pub struct Button {
        pub name: String,
        pub enabled: bool,
        pub invokable: bool,
    }

    #[derive(Clone, Debug, Default)]
    pub struct Tree {
        pub window: Option<Rect>,
        pub bar: Option<Rect>,
        pub buttons: Vec<Button>,
        pub documents: Vec<Rect>,
        elements: Vec<String>,
    }

    impl std::fmt::Display for Tree {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(
                formatter,
                "window {:?}, bar {:?}, buttons {:?}, documents {:?}, elements:",
                self.window, self.bar, self.buttons, self.documents
            )?;
            self.elements.iter().try_for_each(|element| write!(formatter, "\n{element}"))
        }
    }

    impl Tree {
        pub fn button(&self, name: &str) -> Option<&Button> {
            self.buttons.iter().find(|button| button.name == name)
        }

        pub fn invokable(&self, names: &[&str]) -> bool {
            self.bar.is_some() && names.iter().all(|name| self.button(name).is_some_and(|button| button.invokable))
        }
    }

    pub struct Reference(Child);

    impl Drop for Reference {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    impl Reference {
        pub fn start() -> Reference {
            let form = format!(
                "Add-Type -AssemblyName System.Windows.Forms; $form = New-Object System.Windows.Forms.Form; $form.Text = '{REFERENCE}'; [System.Windows.Forms.Application]::Run($form)"
            );
            Reference(
                Command::new("powershell.exe")
                    .args(["-NoProfile", "-NonInteractive", "-Command", &form])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap_or_else(|error| panic!("the reference window does not start: {error}")),
            )
        }

        pub fn pid(&self) -> u32 {
            self.0.id()
        }

        pub fn ended(&mut self) -> Option<String> {
            let status = self.0.try_wait().ok()??;
            let mut stderr = String::new();
            if let Some(mut pipe) = self.0.stderr.take() {
                let _ = std::io::Read::read_to_string(&mut pipe, &mut stderr);
            }
            Some(format!("{status}, stderr: {stderr}"))
        }
    }

    fn rect(bounds: RECT) -> Option<Rect> {
        (bounds.right > bounds.left && bounds.bottom > bounds.top).then(|| Rect {
            x: f64::from(bounds.left),
            y: f64::from(bounds.top),
            width: f64::from(bounds.right - bounds.left),
            height: f64::from(bounds.bottom - bounds.top),
        })
    }

    fn name(element: &IUIAutomationElement) -> String {
        unsafe { element.CurrentName() }.map(|name| name.to_string()).unwrap_or_default()
    }

    fn bounds(element: &IUIAutomationElement) -> Option<Rect> {
        unsafe { element.CurrentBoundingRectangle() }.ok().and_then(rect)
    }

    fn elements(element: &IUIAutomationElement, scope_condition: &IUIAutomationCondition) -> Vec<IUIAutomationElement> {
        let Ok(found) = (unsafe { element.FindAll(TreeScope_Children, scope_condition) }) else {
            return Vec::new();
        };
        let length = unsafe { found.Length() }.unwrap_or(0);
        (0..length).filter_map(|index| unsafe { found.GetElement(index) }.ok()).collect()
    }

    pub struct Automation(IUIAutomation);

    impl Automation {
        pub fn start() -> Automation {
            let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            Automation(
                unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.unwrap_or_else(|error| panic!("UI Automation does not start: {error}")),
            )
        }

        fn condition(&self, kind: UIA_CONTROLTYPE_ID) -> IUIAutomationCondition {
            unsafe { self.0.CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(kind.0)) }
                .unwrap_or_else(|error| panic!("UI Automation refuses a control type condition: {error}"))
        }

        fn window(&self, pid: u32, title: &str) -> Option<IUIAutomationElement> {
            let owned = unsafe {
                self.0
                    .CreatePropertyCondition(UIA_ProcessIdPropertyId, &VARIANT::from(i32::try_from(pid).ok()?))
            }
            .ok()?;
            let root = unsafe { self.0.GetRootElement() }.ok()?;
            elements(&root, &owned).into_iter().find(|window| name(window) == title)
        }

        fn bar(&self, window: &IUIAutomationElement) -> Option<IUIAutomationElement> {
            elements(window, &self.condition(UIA_TitleBarControlTypeId)).into_iter().next()
        }

        pub fn tree(&self, pid: u32, title: &str) -> Tree {
            let Some(window) = self.window(pid, title) else {
                return Tree::default();
            };
            let bar = self.bar(&window);
            let buttons = bar
                .as_ref()
                .map(|bar| elements(bar, &self.condition(UIA_ButtonControlTypeId)))
                .unwrap_or_default()
                .iter()
                .map(|button| Button {
                    name: name(button),
                    enabled: unsafe { button.CurrentIsEnabled() }.is_ok_and(|enabled| enabled.as_bool()),
                    invokable: unsafe { button.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }.is_ok(),
                })
                .collect();
            let mut tree = Tree {
                window: bounds(&window),
                bar: bar.as_ref().and_then(bounds),
                buttons,
                ..Tree::default()
            };
            if let Ok(walker) = unsafe { self.0.ControlViewWalker() } {
                walk(&walker, &window, 0, &mut tree);
            }
            tree
        }

        pub fn invoke(&self, pid: u32, title: &str, wanted: &str) {
            let button = self
                .window(pid, title)
                .and_then(|window| self.bar(&window))
                .and_then(|bar| {
                    elements(&bar, &self.condition(UIA_ButtonControlTypeId))
                        .into_iter()
                        .find(|button| name(button) == wanted)
                })
                .unwrap_or_else(|| panic!("the title bar of {title} has no {wanted} button: {}", self.tree(pid, title)));
            unsafe { button.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }
                .and_then(|pattern| unsafe { pattern.Invoke() })
                .unwrap_or_else(|error| panic!("UI Automation does not invoke {wanted}: {error}"));
        }
    }

    fn walk(walker: &IUIAutomationTreeWalker, element: &IUIAutomationElement, depth: usize, tree: &mut Tree) {
        if depth > DEPTH {
            return;
        }
        let mut child = unsafe { walker.GetFirstChildElement(element) }.ok();
        while let Some(current) = child {
            if tree.elements.len() >= ELEMENTS {
                return;
            }
            let kind = unsafe { current.CurrentControlType() }.unwrap_or_default();
            let class = unsafe { current.CurrentClassName() }.map(|class| class.to_string()).unwrap_or_default();
            let rect = bounds(&current);
            tree.elements.push(format!(
                "{}control {} {:?} class {class} rect {rect:?}",
                "  ".repeat(depth),
                kind.0,
                name(&current)
            ));
            if kind == UIA_DocumentControlTypeId {
                tree.documents.extend(rect);
            } else {
                walk(walker, &current, depth + 1, tree);
            }
            child = unsafe { walker.GetNextSiblingElement(&current) }.ok();
        }
    }
}

#[cfg(windows)]
#[test]
fn the_system_title_bar_sits_above_the_webview_and_each_button_works_through_ui_automation() {
    use uia::{CLOSE, MAXIMIZE, MINIMIZE, REFERENCE, RESTORE};
    let automation = uia::Automation::start();
    let mut reference = uia::Reference::start();
    let buttons = [MINIMIZE, MAXIMIZE, CLOSE];
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(ended) = reference.ended() {
            panic!("the reference window process ended before UI Automation saw its buttons: {ended}");
        }
        let tree = automation.tree(reference.pid(), REFERENCE);
        if tree.invokable(&buttons) {
            break;
        }
        if Instant::now() > deadline {
            assert!(tree.window.is_some(), "UI Automation finds no window titled {REFERENCE}: {tree}");
            eprintln!("OPEN-RUNNER: UI Automation exposes no invokable {buttons:?} in the title bar of the reference window: {tree}");
            return;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    drop(reference);

    let mut shell = Shell::start();
    let pid = shell.pid();
    let deadline = Instant::now() + WITHIN;
    let tree = loop {
        let tree = automation.tree(pid, "OwnMCP");
        if tree.bar.is_some() && !tree.documents.is_empty() {
            break tree;
        }
        assert!(Instant::now() < deadline, "the window has no title bar above a WebView document: {tree}");
        std::thread::sleep(Duration::from_millis(250));
    };
    let header = closed_header(&mut shell);
    let inner = the_page_fills_the_client_area_from_its_top(&mut shell, &header);
    let bar = tree.bar.unwrap_or_default();
    let document = tree.documents[0];
    assert!(
        bar.bottom() <= document.y,
        "the title bar {bar:?} reaches into the WebView {document:?}: {tree}"
    );
    assert!(document.near(inner), "the WebView {document:?} does not fill the client area {inner:?}: {tree}");
    for name in buttons {
        let button = tree.button(name).unwrap_or_else(|| panic!("the title bar has no {name} button: {tree}"));
        assert!(button.enabled, "the {name} button is disabled: {tree}");
        assert!(button.invokable, "the {name} button has no Invoke pattern: {tree}");
    }

    automation.invoke(pid, "OwnMCP", MINIMIZE);
    shell.until("a minimized window after Minimize", |window| window.miniaturized);
    shell.reset();

    automation.invoke(pid, "OwnMCP", MAXIMIZE);
    shell.until("a maximized window after Maximize", |window| window.zoomed);
    let deadline = Instant::now() + WITHIN;
    loop {
        let tree = automation.tree(pid, "OwnMCP");
        if tree.button(RESTORE).is_some_and(|button| button.enabled && button.invokable) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the maximized window shows no enabled, invokable Restore button: {tree}"
        );
        std::thread::sleep(Duration::from_millis(250));
    }
    automation.invoke(pid, "OwnMCP", RESTORE);
    shell.until("a restored window after Restore", |window| !window.zoomed && window.visible);
    shell.reset();

    shell.closes_to_hidden(|shell| automation.invoke(shell.pid(), "OwnMCP", CLOSE));
}

#[cfg(target_os = "linux")]
mod x11 {
    use super::Rect;
    use std::process::{Command, Stdio};

    pub const RC: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <theme><name>Clearlooks</name><titleLayout>NLIMC</titleLayout></theme>
</openbox_config>
"#;

    pub fn output(program: &str, args: &[&str]) -> String {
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

    fn hex(text: &str) -> Option<u64> {
        u64::from_str_radix(text.trim().strip_prefix("0x")?, 16).ok()
    }

    pub fn client(pid: u32) -> Option<u64> {
        output("xdotool", &["search", "--pid", &pid.to_string(), "--name", "^OwnMCP$"])
            .lines()
            .find(|id| output("xprop", &["-id", id.trim(), "WM_NAME"]).trim().ends_with("= \"OwnMCP\""))
            .and_then(|id| id.trim().parse().ok())
    }

    fn info(id: u64) -> String {
        output("xwininfo", &["-id", &id.to_string()])
    }

    fn field(info: &str, name: &str) -> Option<f64> {
        info.lines().find_map(|line| line.trim().strip_prefix(name)?.trim().parse().ok())
    }

    pub fn geometry(id: u64) -> Option<Rect> {
        let info = info(id);
        Some(Rect {
            x: field(&info, "Absolute upper-left X:")?,
            y: field(&info, "Absolute upper-left Y:")?,
            width: field(&info, "Width:")?,
            height: field(&info, "Height:")?,
        })
    }

    pub fn viewable(id: u64) -> bool {
        info(id).contains("Map State: IsViewable")
    }

    pub fn extents(id: u64) -> Option<[f64; 4]> {
        let text = output("xprop", &["-id", &id.to_string(), "_NET_FRAME_EXTENTS"]);
        let values: Vec<f64> = text
            .split_once('=')?
            .1
            .split(',')
            .map(|value| value.trim().parse().ok())
            .collect::<Option<_>>()?;
        values.try_into().ok()
    }

    pub fn parent(id: u64) -> Option<u64> {
        output("xwininfo", &["-children", "-id", &id.to_string()])
            .lines()
            .find_map(|line| hex(line.trim().strip_prefix("Parent window id:")?.split_whitespace().next()?))
    }

    pub fn children(id: u64) -> Vec<u64> {
        output("xwininfo", &["-children", "-id", &id.to_string()])
            .lines()
            .skip_while(|line| !line.trim_end().ends_with("children:") && !line.trim_end().ends_with("child:"))
            .skip(1)
            .filter_map(|line| hex(line.split_whitespace().next()?))
            .collect()
    }

    pub fn states(id: u64) -> String {
        output("xprop", &["-id", &id.to_string(), "_NET_WM_STATE"])
    }

    pub fn click((x, y): (f64, f64)) {
        output(
            "xdotool",
            &[
                "mousemove",
                "--sync",
                &(x.round() as i64).to_string(),
                &(y.round() as i64).to_string(),
                "click",
                "1",
            ],
        );
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Debug)]
struct Frame {
    client: Rect,
    outer: Rect,
    extents: [f64; 4],
    buttons: Vec<Rect>,
}

#[cfg(target_os = "linux")]
fn frame(pid: u32) -> Result<Frame, String> {
    let client = x11::client(pid).ok_or("no client window")?;
    let extents = x11::extents(client).ok_or_else(|| format!("the client {client:#x} has no _NET_FRAME_EXTENTS"))?;
    let outer_id = x11::parent(client).ok_or("the client has no parent")?;
    let outer = x11::geometry(outer_id).ok_or("the frame has no geometry")?;
    let client_rect = x11::geometry(client).ok_or("the client has no geometry")?;
    let band = outer.y + extents[2];
    let mut buttons: Vec<Rect> = x11::children(outer_id)
        .into_iter()
        .filter(|id| *id != client)
        .flat_map(|id| std::iter::once(id).chain(x11::children(id)))
        .filter(|id| x11::viewable(*id))
        .filter_map(x11::geometry)
        .filter(|rect| rect.width == rect.height && rect.width > 4.0 && rect.bottom() <= band)
        .collect();
    buttons.sort_by(|left, right| left.x.total_cmp(&right.x));
    Ok(Frame {
        client: client_rect,
        outer,
        extents,
        buttons: buttons.split_off(buttons.len().saturating_sub(3)),
    })
}

#[cfg(target_os = "linux")]
struct WindowManager(Child, PathBuf);

#[cfg(target_os = "linux")]
impl Drop for WindowManager {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        let _ = std::fs::remove_file(&self.1);
    }
}

#[cfg(target_os = "linux")]
fn openbox() -> WindowManager {
    let rc = std::env::temp_dir().join(format!("ownmcp-frames-openbox-{}.xml", std::process::id()));
    std::fs::write(&rc, x11::RC).unwrap_or_else(|error| panic!("the test cannot write {}: {error}", rc.display()));
    let child = Command::new("openbox")
        .arg("--config-file")
        .arg(&rc)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|error| panic!("openbox does not start: {error}"));
    let manager = WindowManager(child, rc);
    let deadline = Instant::now() + WITHIN;
    while !x11::output("xprop", &["-root", "_NET_SUPPORTING_WM_CHECK"]).contains("window id") {
        assert!(Instant::now() < deadline, "openbox does not manage the display within {WITHIN:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
    manager
}

#[cfg(target_os = "linux")]
fn framed(shell: &Shell, what: &str, wanted: impl Fn(&Frame) -> bool) -> Frame {
    let deadline = Instant::now() + WITHIN;
    loop {
        let found = frame(shell.pid());
        if let Ok(frame) = &found
            && wanted(frame)
        {
            return frame.clone();
        }
        assert!(Instant::now() < deadline, "no {what} within {WITHIN:?}, last {found:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Debug, Deserialize)]
struct Input {
    kind: String,
    target: Option<String>,
    x: f64,
    y: f64,
}

#[cfg(target_os = "linux")]
fn the_pointer_reaches_the_page_at_the_client_origin(shell: &mut Shell, header: &Header, client: Rect) {
    let content = header.content.unwrap_or_else(|| panic!("the page has no content: {header:?}"));
    let scale = shell.state().scale;
    let target = (content.x + content.width / 2.0, content.y + 12.0);
    let before = shell.answer::<Vec<Input>>("clicks", "clicks").len();
    x11::click((client.x + target.0 * scale, client.y + target.1 * scale));
    let deadline = Instant::now() + WITHIN;
    loop {
        let inputs: Vec<Input> = shell.answer("clicks", "clicks");
        let fresh = &inputs[before.min(inputs.len())..];
        let landed = |kind: &str| {
            fresh.iter().any(|input| {
                input.kind == kind && input.target.as_deref() == Some("content") && (input.x - target.0).abs() <= 1.0 && (input.y - target.1).abs() <= 1.0
            })
        };
        if landed("pointerdown") && landed("click") {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "a click at page point {target:?} from the client origin {client:?} reached the page as {fresh:?}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(target_os = "linux")]
#[test]
fn openbox_draws_its_title_bar_above_the_webview_and_each_title_bar_button_works() {
    let _manager = openbox();
    let mut shell = Shell::start();
    let header = closed_header(&mut shell);
    let inner = shell.state().inner();
    let found = framed(&shell, "a framed client", |frame| frame.client.near(inner));
    let [left, _, top, bottom] = found.extents;
    eprintln!(
        "frame extents {:?}, frame {:?}, client {:?}, buttons {:?}",
        found.extents, found.outer, found.client, found.buttons
    );
    assert!(top > 0.0, "the frame has no title bar: {found:?}");
    assert_eq!(
        (found.client.x, found.client.y),
        (found.outer.x + left, found.outer.y + top),
        "the client does not start below the frame's title bar: {found:?}"
    );
    assert_eq!(
        found.outer.height,
        found.client.height + top + bottom,
        "the frame does not wrap the client: {found:?}"
    );
    assert_eq!(found.buttons.len(), 3, "the title bar has no three buttons: {found:?}");
    assert!(
        found.buttons.iter().all(|button| button.bottom() <= found.client.y),
        "a title bar button reaches into the client: {found:?}"
    );
    the_pointer_reaches_the_page_at_the_client_origin(&mut shell, &header, found.client);
    the_page_fills_the_client_area_from_its_top(&mut shell, &header);

    x11::click(found.buttons[0].centre());
    shell.until("a minimized window after a click on iconify", |window| window.miniaturized);
    shell.reset();

    let found = framed(&shell, "a framed client before maximize", |frame| frame.client.near(inner));
    x11::click(found.buttons[1].centre());
    shell.until("a maximized window after a click on maximize", |window| window.zoomed);
    let client = x11::client(shell.pid()).unwrap_or_else(|| panic!("the maximized window has no client"));
    let states = x11::states(client);
    assert!(
        states.contains("_NET_WM_STATE_MAXIMIZED_VERT") && states.contains("_NET_WM_STATE_MAXIMIZED_HORZ"),
        "the window manager does not record the maximized state: {states}"
    );
    let maximized = framed(&shell, "a maximized frame", |frame| frame.buttons.len() == 3);
    x11::click(maximized.buttons[1].centre());
    shell.until("a restored window after a second click on maximize", |window| !window.zoomed && window.visible);
    shell.reset();

    let found = framed(&shell, "a framed client before close", |frame| frame.client.near(inner));
    shell.closes_to_hidden(|_| x11::click(found.buttons[2].centre()));
}
