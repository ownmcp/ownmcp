#![cfg(all(feature = "custom-protocol", feature = "webview-probe"))]

use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const WITHIN: Duration = Duration::from_secs(10);
const DEFAULT: (f64, f64) = (1280.0, 800.0);
const MINIMUM: (f64, f64) = (600.0, 480.0);
const SLACK: f64 = 1.0;

static ALONE: Mutex<()> = Mutex::new(());

static STARTED: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn scaled(self, scale: f64) -> Rect {
        Rect {
            x: self.x / scale,
            y: self.y / scale,
            width: self.width / scale,
            height: self.height / scale,
        }
    }

    fn centre(self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }

    fn holds(self, (x, y): (f64, f64)) -> bool {
        self.x <= x && x < self.x + self.width && self.y <= y && y < self.y + self.height
    }

    fn encloses(self, other: Rect) -> bool {
        self.x - SLACK <= other.x
            && self.y - SLACK <= other.y
            && other.x + other.width <= self.x + self.width + SLACK
            && other.y + other.height <= self.y + self.height + SLACK
    }
}

#[cfg(target_os = "macos")]
#[derive(Clone, Debug, Deserialize)]
struct State {
    visible: bool,
    miniaturized: bool,
    zoomed: bool,
    fullscreen: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    buttons: Vec<Option<Rect>>,
    screens: Vec<Rect>,
}

#[cfg(not(target_os = "macos"))]
#[derive(Clone, Debug, Deserialize)]
struct State {
    visible: bool,
    miniaturized: bool,
    zoomed: bool,
    fullscreen: bool,
    scale: f64,
    outer: Option<Rect>,
    inner: Option<Rect>,
    screens: Vec<Rect>,
}

#[derive(Debug)]
struct Placement {
    size: (f64, f64),
    reach: Rect,
    controls: Vec<Rect>,
    work: Rect,
    screens: Vec<Rect>,
}

impl State {
    fn shown(&self) -> bool {
        self.visible && !self.miniaturized && !self.zoomed && !self.fullscreen
    }

    #[cfg(target_os = "macos")]
    fn placement(&self) -> Placement {
        let frame = Rect {
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
        };
        let controls = self
            .buttons
            .iter()
            .map(|button| {
                let button = button.unwrap_or_else(|| panic!("the window lacks a title bar button: {self:?}"));
                Rect {
                    x: frame.x + button.x,
                    y: frame.y + button.y,
                    ..button
                }
            })
            .collect();
        Placement {
            size: (frame.width, frame.height),
            reach: frame,
            controls,
            work: work(&self.screens, frame),
            screens: self.screens.clone(),
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn placement(&self) -> Placement {
        let outer = self.outer.unwrap_or_else(|| panic!("the window reports no frame: {self:?}")).scaled(self.scale);
        let inner = self
            .inner
            .unwrap_or_else(|| panic!("the window reports no client area: {self:?}"))
            .scaled(self.scale);
        let reach = Rect {
            x: inner.x,
            y: outer.y,
            width: inner.width,
            height: inner.y + inner.height - outer.y,
        };
        let screens: Vec<Rect> = self.screens.iter().map(|screen| screen.scaled(self.scale)).collect();
        Placement {
            size: (inner.width, inner.height),
            reach,
            controls: vec![Rect {
                height: inner.y - outer.y,
                ..reach
            }],
            work: work(&screens, reach),
            screens,
        }
    }
}

fn work(screens: &[Rect], frame: Rect) -> Rect {
    screens
        .iter()
        .copied()
        .find(|screen| screen.holds(frame.centre()))
        .or_else(|| screens.first().copied())
        .unwrap_or_else(|| panic!("the window reports no screen"))
}

#[derive(Debug, PartialEq, Deserialize)]
struct Sight {
    now: String,
    told: String,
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

fn app(home: &Path) -> Command {
    let mut command = Command::new(SHELL);
    command
        .env("HOME", home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("OWNMCP_PROBE_MODE", "driver");
    command
}

impl Shell {
    fn start() -> Shell {
        let home = std::env::temp_dir().join(format!("ownmcp-launch-{}-{}", std::process::id(), STARTED.fetch_add(1, Ordering::Relaxed)));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
        let mut child = app(&home)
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
        Shell { child, input, lines, home }
    }

    fn seen(&self) -> Vec<String> {
        self.lines.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn rendered() -> Shell {
        let shell = Shell::start();
        let deadline = Instant::now() + COLD_START;
        while !shell.seen().iter().any(|line| line.starts_with("shown ")) {
            assert!(Instant::now() < deadline, "no rendered first view within {COLD_START:?}: {:#?}", shell.seen());
            std::thread::sleep(Duration::from_millis(20));
        }
        shell
    }

    fn send(&mut self, step: &str) {
        writeln!(self.input, "{step}").unwrap_or_else(|error| panic!("the driver does not take {step}: {error}"));
        self.input.flush().unwrap_or_else(|error| panic!("the driver does not take {step}: {error}"));
    }

    fn answer<T: DeserializeOwned>(&mut self, step: &str) -> T {
        let before = self.seen().len();
        self.send(step);
        let prefix = format!("driver {step} ");
        let deadline = Instant::now() + WITHIN;
        loop {
            if let Some(line) = self.seen()[before..].iter().find_map(|line| line.strip_prefix(&prefix).map(str::to_owned)) {
                return serde_json::from_str(&line).unwrap_or_else(|error| panic!("the driver answered {step} with {line}: {error}"));
            }
            assert!(Instant::now() < deadline, "no {step} within {WITHIN:?}: {:#?}", &self.seen()[before..]);
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn state(&mut self) -> State {
        self.answer("state")
    }

    fn page_learns(&mut self, seen: &str, after: &str) {
        let wanted = Sight {
            now: seen.to_owned(),
            told: seen.to_owned(),
        };
        let deadline = Instant::now() + WITHIN;
        loop {
            let sight: Sight = self.answer("sight");
            if sight == wanted {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "{after}: the page does not learn within {WITHIN:?} that it is {seen}: {sight:?}, {:?}",
                self.state()
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

#[test]
fn the_first_window_opens_inside_the_work_area_with_its_controls_in_reach() {
    let _alone = ALONE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut shell = Shell::rendered();
    let deadline = Instant::now() + WITHIN;
    let state = loop {
        let state = shell.state();
        if state.shown() {
            break state;
        }
        assert!(Instant::now() < deadline, "no shown window within {WITHIN:?}: {state:?}");
        std::thread::sleep(Duration::from_millis(50));
    };
    std::thread::sleep(Duration::from_secs(1));
    let settled = shell.state();
    let placement = settled.placement();
    eprintln!("FIRST-LAUNCH {placement:?} from {settled:?}, first shown {state:?}");

    let (width, height) = placement.size;
    assert!(
        width >= MINIMUM.0 - SLACK && height >= MINIMUM.1 - SLACK,
        "the first window is smaller than its minimum: {placement:?}"
    );
    assert!(
        width <= DEFAULT.0 + SLACK && height <= DEFAULT.1 + SLACK,
        "the first window is larger than its default: {placement:?}"
    );
    assert!(placement.work.encloses(placement.reach), "the first window leaves the work area: {placement:?}");
    for control in &placement.controls {
        assert!(
            placement.work.encloses(*control),
            "a title bar control {control:?} lies outside the work area: {placement:?}"
        );
    }
}

#[test]
fn the_page_learns_when_nobody_can_see_its_window_and_when_somebody_can_again() {
    let _alone = ALONE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut shell = Shell::rendered();
    shell.page_learns("visible", "the first window");
    let ways: &[(&str, &str)] = if cfg!(windows) {
        &[("hide", "focus")]
    } else {
        &[("hide", "focus"), ("minimize", "restore")]
    };
    for &(leaves, returns) in ways {
        shell.send(leaves);
        shell.page_learns("hidden", leaves);
        shell.send(returns);
        shell.page_learns("visible", returns);
    }
    shell.send("focus");
    shell.page_learns("visible", "a window opened twice");
}

#[cfg(windows)]
#[test]
fn a_second_start_shows_the_page_of_a_hidden_window() {
    let _alone = ALONE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut shell = Shell::rendered();
    shell.page_learns("visible", "the first window");
    shell.send("hide");
    shell.page_learns("hidden", "hide");
    let mut second = app(&shell.home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|error| panic!("the second start fails: {error}"));
    shell.page_learns("visible", "a second start");
    let state = shell.state();
    assert!(state.shown(), "the second start leaves the window hidden: {state:?}");
    let ended = second.wait().unwrap_or_else(|error| panic!("the second start has no end: {error}"));
    assert!(ended.success(), "the second start ends with {ended}");
}
