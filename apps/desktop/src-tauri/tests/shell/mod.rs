use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
pub const WITHIN: Duration = Duration::from_secs(10);
const WIDE: (f64, f64) = (1120.0, 720.0);
const MARGIN: f64 = 24.0;
const TITLE_ROOM: f64 = 64.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn bottom(self) -> f64 {
        self.y + self.height
    }

    pub fn near(self, other: Rect) -> bool {
        (self.x - other.x).abs() <= 1.0
            && (self.y - other.y).abs() <= 1.0
            && (self.width - other.width).abs() <= 1.0
            && (self.height - other.height).abs() <= 1.0
    }

    #[cfg(target_os = "linux")]
    pub fn centre(self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct Window {
    pub visible: bool,
    pub miniaturized: bool,
    pub zoomed: bool,
    pub fullscreen: bool,
    pub scale: f64,
    pub inner: Option<Rect>,
    pub screens: Vec<Rect>,
}

impl Window {
    pub fn inner(&self) -> Rect {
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
pub struct Viewport {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Header {
    pub settled: bool,
    pub viewport: Viewport,
    pub header: Option<Rect>,
    #[cfg(target_os = "linux")]
    pub content: Option<Rect>,
    pub expanded: Option<String>,
    pub mode: Option<String>,
}

impl Header {
    fn docked_in(&self, window: &Window) -> bool {
        let inner = window.inner.unwrap_or_default();
        self.settled
            && self.header.is_some()
            && self.mode.as_deref() == Some("docked")
            && (self.viewport.width * window.scale - inner.width).abs() <= 1.0
            && (self.viewport.height * window.scale - inner.height).abs() <= 1.0
    }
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
        fit.width >= 600.0 && fit.height >= 480.0,
        "the screen {screen:?} at scale {scale} leaves {fit:?}, below the window's minimum size"
    );
    fit
}

pub struct Shell {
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
    pub fn launch() -> Shell {
        let home = std::env::temp_dir().join(format!("ownmcp-frames-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
        let mut child = Command::new(SHELL)
            .arg("--background")
            .env("HOME", &home)
            .env("XDG_DATA_HOME", home.join("data"))
            .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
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
        let shell = Shell {
            child,
            input,
            lines,
            home,
            frame: Rect::default(),
        };
        shell.wait_for(COLD_START, "a rendered first view", |seen| seen.iter().any(|line| line.starts_with("shown ")));
        shell
    }

    pub fn start() -> Shell {
        let mut shell = Shell::launch();
        shell.frame = fit(&shell.state());
        shell.reset();
        shell
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn seen(&self) -> Vec<String> {
        self.lines.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    pub fn wait_for(&self, within: Duration, what: &str, found: impl Fn(&[String]) -> bool) {
        let deadline = Instant::now() + within;
        while !found(&self.seen()) {
            assert!(Instant::now() < deadline, "no {what} within {within:?}: {:#?}", self.seen());
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    pub fn send(&mut self, step: &str) {
        writeln!(self.input, "{step}").unwrap_or_else(|error| panic!("the driver does not take {step}: {error}"));
        self.input.flush().unwrap_or_else(|error| panic!("the driver does not take {step}: {error}"));
    }

    pub fn answer<T: DeserializeOwned>(&mut self, step: &str, name: &str) -> T {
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

    pub fn state(&mut self) -> Window {
        self.answer("state", "state")
    }

    pub fn until(&mut self, what: &str, wanted: impl Fn(&Window) -> bool) -> Window {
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

    pub fn settled_header(&mut self, wanted: impl Fn(&Header) -> bool) -> Header {
        let deadline = Instant::now() + WITHIN;
        loop {
            let window = self.state();
            let header: Header = self.answer("header", "header");
            if header.docked_in(&window) && wanted(&header) {
                return header;
            }
            assert!(
                Instant::now() < deadline,
                "no settled docked header filling the client area {:?} within {WITHIN:?}, last {header:?}",
                window.inner
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    pub fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    pub fn hidden(&self) -> usize {
        self.seen().iter().filter(|line| line.as_str() == "window hidden").count()
    }

    pub fn reset(&mut self) -> Window {
        let frame = self.frame;
        self.send("restore");
        self.until("a restored window", |window| !window.miniaturized && !window.zoomed && !window.fullscreen);
        self.send(&format!("move {} {}", frame.x, frame.y));
        self.send(&format!("size {} {}", frame.width, frame.height));
        self.send("show");
        self.send("focus");
        self.until(&format!("a visible window sized {frame:?}"), |window| window.at_rest(frame))
    }

    pub fn closes_to_hidden(&mut self, close: impl FnOnce(&mut Shell)) {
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

pub fn closed_header(shell: &mut Shell) -> Header {
    if shell.settled_header(|_| true).expanded.as_deref() == Some("true") {
        shell.send("click sidebar");
    }
    shell.settled_header(|header| header.expanded.as_deref() == Some("false"))
}

pub fn the_page_fills_the_client_area_from_its_top(shell: &mut Shell, header: &Header) -> Rect {
    let window = shell.state();
    let inner = window.inner();
    let top = header.header.unwrap_or_else(|| panic!("the page has no header: {header:?}"));
    assert_eq!(
        (top.x, top.y),
        (0.0, 0.0),
        "the closed panel's header does not start at the client area's corner: {header:?}"
    );
    assert!(
        (header.viewport.width * window.scale - inner.width).abs() <= 1.0 && (header.viewport.height * window.scale - inner.height).abs() <= 1.0,
        "the page viewport {:?} at scale {} does not fill the client area {inner:?}",
        header.viewport,
        window.scale
    );
    inner
}

#[cfg(target_os = "linux")]
pub mod x11 {
    use super::Rect;
    use std::process::{Command, Stdio};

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

    pub fn client(pid: u32) -> Option<u64> {
        output("xdotool", &["search", "--all", "--pid", &pid.to_string(), "--name", "^OwnMCP$"])
            .lines()
            .find(|id| output("xprop", &["-id", id.trim(), "WM_NAME"]).trim().ends_with("= \"OwnMCP\""))
            .and_then(|id| id.trim().parse().ok())
    }

    pub fn info(id: u64) -> String {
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
#[derive(Clone, Debug, Deserialize)]
pub struct Input {
    pub kind: String,
    pub target: Option<String>,
    pub x: f64,
    pub y: f64,
}

#[cfg(target_os = "linux")]
pub fn the_pointer_reaches_the_page_at_the_client_origin(shell: &mut Shell, header: &Header, client: Rect) {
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
