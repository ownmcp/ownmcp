use ownmcp_supervisor::{Paused, Supervisor};
use std::io::{BufRead, Read};
use tauri::http::HeaderMap;
use tauri::ipc::Invoke;
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, RunEvent, Url, WebviewWindow, Wry};

const SCRIPT: &str = include_str!("probe.js");

pub fn fixture(url: &Url) -> bool {
    std::env::var("OWNMCP_PROBE_REMOTE")
        .ok()
        .and_then(|remote| remote.parse::<Url>().ok())
        .is_some_and(|remote| remote.origin() == url.origin())
}

fn foreign(headers: &HeaderMap) -> Option<&str> {
    let origin = headers
        .get("origin")
        .or_else(|| headers.get("probe-origin"))?
        .to_str()
        .unwrap_or("an unreadable origin");
    (!origin.parse().is_ok_and(|url| crate::bundled(&url))).then_some(origin)
}

pub fn counted(handler: impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static) -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        match foreign(invoke.message.headers()) {
            Some(origin) => eprintln!("entered {} from {origin}", invoke.message.command()),
            None => eprintln!("entered {}", invoke.message.command()),
        }
        handler(invoke)
    }
}

pub struct Settled(pub u32);

impl Drop for Settled {
    fn drop(&mut self) {
        eprintln!("settled rpc {}", self.0);
    }
}

pub fn plugin() -> TauriPlugin<Wry> {
    let text = |name: &str| serde_json::to_string(&std::env::var(name).unwrap_or_default()).unwrap_or_else(|_| "\"\"".into());
    let (remote, mode) = (text("OWNMCP_PROBE_REMOTE"), text("OWNMCP_PROBE_MODE"));
    tauri::plugin::Builder::<Wry, ()>::new("webview-probe")
        .js_init_script(format!(
            "window.__OWNMCP_PROBE_REMOTE__ = {remote};\nwindow.__OWNMCP_PROBE_MODE__ = {mode};\n{SCRIPT}"
        ))
        .on_event(|app, event| {
            if matches!(event, RunEvent::Ready) && std::env::var("OWNMCP_PROBE_MODE").as_deref() == Ok("driver") {
                drive(app.clone());
            }
        })
        .build()
}

const LINE: u64 = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
enum Step {
    Hide,
    Show,
    Focus,
    Minimize,
    Restore,
    Size(u32, u32),
    Move(i32, i32),
    Click(Target),
    Header,
    Clicks,
    Drags,
    Hit(i32, i32),
    Burst(u32, u64),
    State,
    Press(Button),
    Recovery,
    Accounts,
    Restart,
    Pause,
    Resume,
    Engine,
    Settings,
    Tray,
    Windows,
    Quit,
    NewestVersion,
    Updated,
    Gate(String),
    Need(Vec<(String, String)>, bool),
    Arrive(String, String),
    Folder(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Target {
    Restart,
    Sidebar,
}

impl Target {
    const fn selector(self) -> &'static str {
        match self {
            Target::Restart => r#"[data-test="restart-engine"]"#,
            Target::Sidebar => r#"[data-sidebar="trigger"]"#,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Button {
    Close,
    Minimize,
    Zoom,
}

fn step(line: &[u8]) -> Option<Step> {
    match line {
        b"hide" => Some(Step::Hide),
        b"show" => Some(Step::Show),
        b"focus" => Some(Step::Focus),
        b"minimize" => Some(Step::Minimize),
        b"restore" => Some(Step::Restore),
        b"click restart-engine" => Some(Step::Click(Target::Restart)),
        b"click sidebar" => Some(Step::Click(Target::Sidebar)),
        b"header" => Some(Step::Header),
        b"clicks" => Some(Step::Clicks),
        b"drags" => Some(Step::Drags),
        b"state" => Some(Step::State),
        b"press close" => Some(Step::Press(Button::Close)),
        b"press minimize" => Some(Step::Press(Button::Minimize)),
        b"press zoom" => Some(Step::Press(Button::Zoom)),
        b"recovery" => Some(Step::Recovery),
        b"accounts" => Some(Step::Accounts),
        b"invoke restart" => Some(Step::Restart),
        b"pause" => Some(Step::Pause),
        b"resume" => Some(Step::Resume),
        b"engine" => Some(Step::Engine),
        b"settings" => Some(Step::Settings),
        b"tray" => Some(Step::Tray),
        b"windows" => Some(Step::Windows),
        b"quit" => Some(Step::Quit),
        b"newest-version" => Some(Step::NewestVersion),
        b"updated" => Some(Step::Updated),
        b"connected" => Some(Step::Need(Vec::new(), true)),
        _ => {
            if let Some(name) = line.strip_prefix(b"gate ") {
                let name = std::str::from_utf8(name).ok()?;
                return (!name.is_empty() && name.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'-')).then(|| Step::Gate(name.to_owned()));
            }
            if let Some(needs) = line.strip_prefix(b"need") {
                let needs = std::str::from_utf8(needs).ok()?.split_terminator(',');
                let named = needs.map(|need| need.trim().split_once('=').map(|(account, label)| (account.to_owned(), label.to_owned())));
                return named.collect::<Option<Vec<_>>>().map(|needs| {
                    let connected = !needs.is_empty();
                    Step::Need(needs, connected)
                });
            }
            if let Some(arrival) = line.strip_prefix(b"arrive ") {
                let (place, label) = std::str::from_utf8(arrival).ok()?.split_once('=')?;
                return Some(Step::Arrive(place.to_owned(), label.to_owned()));
            }
            if let Some(folder) = line.strip_prefix(b"folder ") {
                return Some(Step::Folder(std::str::from_utf8(folder).ok()?.to_owned()));
            }
            if let Some(point) = line.strip_prefix(b"hit ") {
                let (x, y) = std::str::from_utf8(point).ok()?.split_once(' ')?;
                return Some(Step::Hit(x.parse().ok()?, y.parse().ok()?));
            }
            if let Some(burst) = line.strip_prefix(b"burst ") {
                let (count, gap) = std::str::from_utf8(burst).ok()?.split_once(' ')?;
                return Some(Step::Burst(count.parse().ok()?, gap.parse().ok()?));
            }
            if let Some(size) = line.strip_prefix(b"size ") {
                let (width, height) = std::str::from_utf8(size).ok()?.split_once(' ')?;
                return Some(Step::Size(width.parse().ok()?, height.parse().ok()?));
            }
            let (x, y) = std::str::from_utf8(line.strip_prefix(b"move ")?).ok()?.split_once(' ')?;
            Some(Step::Move(x.parse().ok()?, y.parse().ok()?))
        }
    }
}

fn on_window(app: &AppHandle, act: impl FnOnce(&WebviewWindow) + Send + 'static) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window(crate::WINDOW) {
            act(&window);
        }
    });
}

fn page(app: &AppHandle, script: &str) {
    if let Some(window) = app.get_webview_window(crate::WINDOW)
        && window.url().is_ok_and(|url| crate::bundled(&url))
    {
        let _ = window.eval(script);
    }
}

fn evaluate(app: &AppHandle, name: &'static str, script: &str) {
    if let Some(window) = app.get_webview_window(crate::WINDOW)
        && window.url().is_ok_and(|url| crate::bundled(&url))
    {
        let _ = window.eval_with_callback(script, move |raw| {
            let value = serde_json::from_str::<String>(&raw).unwrap_or(raw);
            eprintln!("driver {name} {value}");
        });
    }
}

fn run(app: &AppHandle, step: Step, paused: &mut Option<Paused>) {
    match step {
        Step::Hide => crate::present(app, false),
        Step::Show => on_window(app, |window| drop(window.show())),
        Step::Focus => crate::present(app, true),
        Step::Minimize => on_window(app, |window| drop(window.minimize())),
        Step::Restore => on_window(app, restore),
        Step::Size(width, height) => on_window(app, move |window| drop(window.set_size(LogicalSize::new(width, height)))),
        Step::Move(x, y) => on_window(app, move |window| drop(window.set_position(LogicalPosition::new(x, y)))),
        Step::Click(target) => page(
            app,
            &format!(
                "(function press(left) {{ const target = document.querySelector('{}'); if (target !== null && !target.disabled && target.ariaDisabled !== 'true') target.click(); else if (left > 0) setTimeout(() => press(left - 1), 50); }})(200)",
                target.selector()
            ),
        ),
        Step::Header => evaluate(app, "header", "JSON.stringify(window.__OWNMCP_PROBE__.header())"),
        Step::Clicks => evaluate(app, "clicks", "JSON.stringify(window.__OWNMCP_PROBE__.clicks())"),
        Step::Drags => evaluate(app, "drags", "JSON.stringify(window.__OWNMCP_PROBE__.drags())"),
        Step::Hit(x, y) => evaluate(app, "hit", &format!("JSON.stringify(window.__OWNMCP_PROBE__.hit({x}, {y}))")),
        Step::Burst(count, gap) => {
            for number in 1..=count {
                if number > 1 {
                    std::thread::sleep(std::time::Duration::from_millis(gap));
                }
                crate::receive(app, [format!("{}integration/burst-{number:03}", crate::links::SCHEME)]);
            }
        }
        Step::State => on_window(app, |window| eprintln!("driver state {}", state(window))),
        Step::Press(button) => on_window(app, move |window| press(window, button)),
        Step::Recovery => evaluate(app, "recovery", "JSON.stringify(window.__OWNMCP_PROBE__.recovery())"),
        Step::Accounts => evaluate(app, "accounts", "JSON.stringify(window.__OWNMCP_PROBE__.accounts())"),
        Step::Restart => page(app, "void window.__OWNMCP_PROBE__.restart()"),
        Step::Pause => {
            *paused = app.state::<Supervisor>().pause().ok();
            eprintln!("driver pause {}", if paused.is_some() { "held" } else { "refused" });
        }
        Step::Resume => *paused = None,
        Step::Engine => {
            let status = app.state::<Supervisor>().status();
            let report = serde_json::json!({ "phase": format!("{:?}", status.phase), "engine": status.engine, "spawns": status.spawns });
            eprintln!("driver engine {report}");
        }
        Step::Settings => crate::go_to(app, crate::links::Place::Settings),
        Step::Windows => eprintln!("driver windows {}", app.webview_windows().len()),
        Step::Quit => app.exit(0),
        Step::NewestVersion => page(app, "void window.__TAURI_INTERNALS__.invoke('place_open', { place: 'newestVersion' })"),
        Step::Updated => {
            let app = app.clone();
            std::thread::spawn(move || crate::update::restart(&app));
        }
        Step::Need(needs, connected) => crate::take_needs(
            app,
            needs
                .into_iter()
                .map(|(account, label)| ownmcp_control::generated::AccountInNeed {
                    link: format!("{}/{account}", crate::need::ACCOUNTS),
                    account,
                    title: "You are signed out of R&D".to_owned(),
                    text: format!("{label}: Sign in to R&D <again>."),
                    name: label,
                })
                .collect(),
            connected,
        ),
        Step::Arrive(place, label) => {
            let taken = crate::take_arrival(
                app,
                ownmcp_control::generated::AssistantArrivedParams {
                    link: format!("{}{place}", crate::links::SCHEME),
                    assistant: place,
                    title: "A new assistant signed in".to_owned(),
                    text: format!("“{label}” can use all your accounts. Not you? Open this to remove it."),
                },
            );
            eprintln!("driver arrival taken {taken}");
        }
        Step::Folder(path) => app
            .state::<crate::folder::Folders>()
            .open(path.into(), |outcome| eprintln!("driver folder {outcome:?}")),
        Step::Gate(name) => page(app, &format!("void window.__OWNMCP_GATE__?.run(\"{name}\")")),
        Step::Tray => {
            let app = app.clone();
            std::thread::spawn(move || {
                if let Some(tray) = app.tray_by_id("main") {
                    let _ = tray.with_inner_tray_icon(|inner| inner.show_menu());
                }
                eprintln!("driver tray closed");
            });
        }
    }
}

fn restore(window: &WebviewWindow) {
    if window.is_fullscreen().unwrap_or(false) {
        let _ = window.set_fullscreen(false);
    } else if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    } else if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    }
}

#[cfg(target_os = "macos")]
fn native(window: &WebviewWindow) -> Option<&objc2_app_kit::NSWindow> {
    let pointer = window.ns_window().ok()?.cast::<objc2_app_kit::NSWindow>();
    unsafe { pointer.as_ref() }
}

#[cfg(target_os = "macos")]
fn state(window: &WebviewWindow) -> serde_json::Value {
    use objc2_app_kit::{NSScreen, NSWindowButton, NSWindowStyleMask};
    let (Some(ns), Some(main)) = (native(window), objc2::MainThreadMarker::new()) else {
        return serde_json::Value::Null;
    };
    let frame = ns.frame();
    let screens = NSScreen::screens(main);
    let primary = screens.firstObject().map_or(0.0, |screen| screen.frame().size.height);
    let visible: Vec<serde_json::Value> = screens
        .iter()
        .map(|screen| {
            let area = screen.visibleFrame();
            serde_json::json!({
                "x": area.origin.x,
                "y": primary - area.origin.y - area.size.height,
                "width": area.size.width,
                "height": area.size.height,
            })
        })
        .collect();
    let buttons: Vec<serde_json::Value> = [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton]
        .into_iter()
        .map(|kind| {
            ns.standardWindowButton(kind).map_or(serde_json::Value::Null, |button| {
                let rect = button.convertRect_toView(button.bounds(), None);
                serde_json::json!({
                    "x": rect.origin.x,
                    "y": frame.size.height - rect.origin.y - rect.size.height,
                    "width": rect.size.width,
                    "height": rect.size.height,
                    "enabled": button.isEnabled(),
                })
            })
        })
        .collect();
    serde_json::json!({
        "visible": ns.isVisible(),
        "miniaturized": ns.isMiniaturized(),
        "zoomed": ns.isZoomed(),
        "fullscreen": ns.styleMask().contains(NSWindowStyleMask::FullScreen),
        "key": ns.isKeyWindow(),
        "x": frame.origin.x,
        "y": primary - frame.origin.y - frame.size.height,
        "width": frame.size.width,
        "height": frame.size.height,
        "buttons": buttons,
        "screens": visible,
    })
}

#[cfg(not(target_os = "macos"))]
fn state(window: &WebviewWindow) -> serde_json::Value {
    use tauri::{PhysicalPosition, PhysicalSize};
    let rect = |position: PhysicalPosition<i32>, size: PhysicalSize<u32>| serde_json::json!({ "x": position.x, "y": position.y, "width": size.width, "height": size.height });
    let area = |position: tauri::Result<PhysicalPosition<i32>>, size: tauri::Result<PhysicalSize<u32>>| match (position, size) {
        (Ok(position), Ok(size)) => rect(position, size),
        _ => serde_json::Value::Null,
    };
    let screens: Vec<serde_json::Value> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|monitor| rect(monitor.work_area().position, monitor.work_area().size))
        .collect();
    serde_json::json!({
        "visible": window.is_visible().unwrap_or(false),
        "miniaturized": window.is_minimized().unwrap_or(false),
        "zoomed": window.is_maximized().unwrap_or(false),
        "fullscreen": window.is_fullscreen().unwrap_or(false),
        "focused": window.is_focused().unwrap_or(false),
        "scale": window.scale_factor().unwrap_or(1.0),
        "outer": area(window.outer_position(), window.outer_size()),
        "inner": area(window.inner_position(), window.inner_size()),
        "screens": screens,
    })
}

#[cfg(target_os = "macos")]
fn press(window: &WebviewWindow, button: Button) {
    use objc2_app_kit::NSWindowButton;
    let kind = match button {
        Button::Close => NSWindowButton::CloseButton,
        Button::Minimize => NSWindowButton::MiniaturizeButton,
        Button::Zoom => NSWindowButton::ZoomButton,
    };
    if let Some(button) = native(window).and_then(|ns| ns.standardWindowButton(kind)) {
        unsafe { button.performClick(None) };
    }
}

#[cfg(not(target_os = "macos"))]
fn press(_: &WebviewWindow, _: Button) {}

fn drive(app: AppHandle) {
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        let mut number = 0_u32;
        let mut paused = None;
        loop {
            let mut line = Vec::new();
            match (&mut input).take(LINE + 1).read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            number += 1;
            if line.pop() != Some(b'\n') {
                eprintln!("driver {number} refused");
                if input.skip_until(b'\n').is_err() {
                    return;
                }
                continue;
            }
            match step(&line) {
                Some(step) => {
                    run(&app, step, &mut paused);
                    eprintln!("driver {number} dispatched");
                }
                None => eprintln!("driver {number} refused"),
            }
        }
    });
}
