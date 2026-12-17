#![cfg(all(any(target_os = "macos", windows), feature = "custom-protocol", feature = "webview-probe"))]

use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const WITHIN: Duration = Duration::from_secs(15);
const SETTLE: Duration = Duration::from_secs(5);
const PAUSED: &str = "An update is installing. Restart returns when it finishes.";

#[derive(Debug, PartialEq, Eq)]
enum Row {
    Item { label: String, enabled: bool },
    Separator,
}

fn menu(state: &str) -> Vec<Row> {
    let item = |label: &str| Row::Item {
        label: label.to_owned(),
        enabled: true,
    };
    [item(state), Row::Separator, item("Open OwnMCP"), Row::Separator, item("Quit")]
        .into_iter()
        .filter(|row| cfg!(target_os = "macos") || *row != Row::Separator)
        .collect()
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
struct Engine {
    phase: String,
    engine: Option<u32>,
    spawns: u32,
}

#[derive(Debug, Deserialize)]
struct Recovery {
    visible: bool,
    disabled: Option<bool>,
    lines: Vec<Option<String>>,
}

fn engine_binary() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../engine/dist")
        .join(if cfg!(windows) { "ownmcp-engine.exe" } else { "ownmcp-engine" })
}

#[cfg(target_os = "macos")]
fn alive(pid: u32) -> bool {
    i32::try_from(pid).is_ok_and(|pid| unsafe { libc::kill(pid, 0) } == 0)
}

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return false;
    }
    let mut code = 0_u32;
    let read = unsafe { GetExitCodeProcess(handle, &mut code) } != 0;
    unsafe { CloseHandle(handle) };
    read && u32::try_from(STILL_ACTIVE).is_ok_and(|active| code == active)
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

impl Shell {
    fn start() -> Shell {
        let scratch = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
        let home = scratch.join(format!("ownmcp-pause-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
        let mut child = Command::new(SHELL)
            .arg("--background")
            .env("HOME", &home)
            .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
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
        Shell { child, input, lines, home }
    }

    fn pid(&self) -> u32 {
        self.child.id()
    }

    fn seen(&self) -> Vec<String> {
        self.lines.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn line(&self, within: Duration, after: usize, wanted: impl Fn(&str) -> bool) -> usize {
        let deadline = Instant::now() + within;
        loop {
            if let Some(index) = self.seen().iter().skip(after).position(|line| wanted(line)) {
                return index + after;
            }
            assert!(
                Instant::now() < deadline,
                "no expected shell line within {within:?}: {:#?}",
                &self.seen()[after..]
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn send(&mut self, step: &str) {
        writeln!(self.input, "{step}").unwrap_or_else(|error| panic!("the driver does not take {step}: {error}"));
        self.input.flush().unwrap_or_else(|error| panic!("the driver does not take {step}: {error}"));
    }

    fn answer<T: DeserializeOwned>(&mut self, step: &str, name: &str) -> T {
        let prefix = format!("driver {name} ");
        let before = self.seen().len();
        self.send(step);
        let at = self.line(WITHIN, before, |line| line.starts_with(&prefix));
        let text = self.seen()[at][prefix.len()..].to_owned();
        serde_json::from_str(&text).unwrap_or_else(|error| panic!("the driver answered {step} with {text}: {error}"))
    }

    fn engine(&mut self) -> Engine {
        self.answer("engine", "engine")
    }

    fn until_engine(&mut self, within: Duration, what: &str, wanted: impl Fn(&Engine) -> bool) -> Engine {
        let deadline = Instant::now() + within;
        loop {
            let engine = self.engine();
            if wanted(&engine) {
                return engine;
            }
            assert!(Instant::now() < deadline, "no {what} within {within:?}, last {engine:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn recovery(&mut self) -> Recovery {
        self.answer("recovery", "recovery")
    }

    fn answers(&self) -> bool {
        Command::new(engine_binary())
            .arg("doctor")
            .env("HOME", &self.home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }

    fn tray(&mut self, menus: &native::Menus) -> Vec<Row> {
        let before = self.seen().len();
        self.send("tray");
        let pid = self.pid();
        let deadline = Instant::now() + WITHIN;
        let rows = loop {
            if let Some(rows) = menus.open(pid) {
                break rows;
            }
            assert!(Instant::now() < deadline, "no open tray menu within {WITHIN:?}: {:#?}", &self.seen()[before..]);
            std::thread::sleep(Duration::from_millis(100));
        };
        menus.choose(pid, "Open OwnMCP");
        self.line(WITHIN, before, |line| line == "driver tray closed");
        rows
    }
}

#[cfg(target_os = "macos")]
mod native {
    use super::Row;
    use std::ffi::c_void;

    type Ref = *const c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXUIElementCreateApplication(pid: i32) -> Ref;
        fn AXUIElementCopyAttributeValue(element: Ref, attribute: Ref, value: *mut Ref) -> i32;
        fn AXUIElementPerformAction(element: Ref, action: Ref) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(value: Ref);
        fn CFRetain(value: Ref) -> Ref;
        fn CFGetTypeID(value: Ref) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFArrayGetTypeID() -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFBooleanGetValue(value: Ref) -> bool;
        fn CFArrayGetCount(array: Ref) -> isize;
        fn CFArrayGetValueAtIndex(array: Ref, index: isize) -> Ref;
        fn CFStringCreateWithBytes(allocator: Ref, bytes: *const u8, length: isize, encoding: u32, external: bool) -> Ref;
        fn CFStringGetLength(string: Ref) -> isize;
        fn CFStringGetCString(string: Ref, buffer: *mut u8, size: isize, encoding: u32) -> bool;
    }

    const UTF8: u32 = 0x0800_0100;

    struct Owned(Ref);

    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe { CFRelease(self.0) };
        }
    }

    impl Owned {
        fn new(value: Ref) -> Option<Owned> {
            (!value.is_null()).then_some(Owned(value))
        }

        fn string(text: &str) -> Owned {
            let length = isize::try_from(text.len()).unwrap_or_else(|_| panic!("{text} is too long"));
            Owned::new(unsafe { CFStringCreateWithBytes(std::ptr::null(), text.as_ptr(), length, UTF8, false) })
                .unwrap_or_else(|| panic!("Core Foundation refuses the string {text}"))
        }

        fn attribute(&self, name: &str) -> Option<Owned> {
            let mut value = std::ptr::null();
            let error = unsafe { AXUIElementCopyAttributeValue(self.0, Owned::string(name).0, &mut value) };
            if error == 0 { Owned::new(value) } else { None }
        }

        fn children(&self) -> Vec<Owned> {
            let Some(array) = self
                .attribute("AXChildren")
                .filter(|array| unsafe { CFGetTypeID(array.0) == CFArrayGetTypeID() })
            else {
                return Vec::new();
            };
            (0..unsafe { CFArrayGetCount(array.0) })
                .filter_map(|index| Owned::new(unsafe { CFRetain(CFArrayGetValueAtIndex(array.0, index)) }))
                .collect()
        }

        fn text(&self, name: &str) -> Option<String> {
            let value = self.attribute(name).filter(|value| unsafe { CFGetTypeID(value.0) == CFStringGetTypeID() })?;
            let size = unsafe { CFStringGetLength(value.0) } * 4 + 1;
            let mut buffer = vec![0_u8; usize::try_from(size).ok()?];
            unsafe { CFStringGetCString(value.0, buffer.as_mut_ptr(), size, UTF8) }.then_some(())?;
            let end = buffer.iter().position(|byte| *byte == 0).unwrap_or(buffer.len());
            String::from_utf8(buffer[..end].to_vec()).ok()
        }

        fn flag(&self, name: &str) -> Option<bool> {
            let value = self.attribute(name).filter(|value| unsafe { CFGetTypeID(value.0) == CFBooleanGetTypeID() })?;
            Some(unsafe { CFBooleanGetValue(value.0) })
        }
    }

    pub struct Menus;

    impl Menus {
        pub fn start() -> Menus {
            assert!(
                unsafe { AXIsProcessTrusted() },
                "the test process has no accessibility access, so it cannot read the status menu"
            );
            Menus
        }

        fn items(pid: u32) -> Option<Vec<Owned>> {
            let application = Owned::new(unsafe { AXUIElementCreateApplication(i32::try_from(pid).ok()?) })?;
            let bar = application.attribute("AXExtrasMenuBar")?;
            let menu = bar
                .children()
                .into_iter()
                .flat_map(|item| item.children())
                .find(|child| child.text("AXRole").as_deref() == Some("AXMenu"))?;
            Some(menu.children())
        }

        pub fn open(&self, pid: u32) -> Option<Vec<Row>> {
            let items = Menus::items(pid)?;
            (!items.is_empty()).then(|| {
                items
                    .iter()
                    .map(|item| match item.text("AXTitle").unwrap_or_default() {
                        title if title.is_empty() => Row::Separator,
                        label => Row::Item {
                            label,
                            enabled: item.flag("AXEnabled").unwrap_or(false),
                        },
                    })
                    .collect()
            })
        }

        pub fn choose(&self, pid: u32, label: &str) {
            let item = Menus::items(pid)
                .unwrap_or_default()
                .into_iter()
                .find(|item| item.text("AXTitle").as_deref() == Some(label))
                .unwrap_or_else(|| panic!("the open status menu has no {label} item"));
            let error = unsafe { AXUIElementPerformAction(item.0, Owned::string("AXPress").0) };
            assert_eq!(error, 0, "the {label} item refuses AXPress");
        }
    }
}

#[cfg(windows)]
mod native {
    use super::Row;
    use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
    use windows::Win32::System::Variant::VARIANT;
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationCondition, IUIAutomationElement, IUIAutomationInvokePattern, TreeScope_Children, UIA_ControlTypePropertyId,
        UIA_InvokePatternId, UIA_MenuControlTypeId, UIA_MenuItemControlTypeId, UIA_ProcessIdPropertyId,
    };

    pub struct Menus(IUIAutomation);

    fn children(element: &IUIAutomationElement, condition: &IUIAutomationCondition) -> Vec<IUIAutomationElement> {
        let Ok(found) = (unsafe { element.FindAll(TreeScope_Children, condition) }) else {
            return Vec::new();
        };
        let length = unsafe { found.Length() }.unwrap_or(0);
        (0..length).filter_map(|index| unsafe { found.GetElement(index) }.ok()).collect()
    }

    fn name(element: &IUIAutomationElement) -> String {
        unsafe { element.CurrentName() }.map(|name| name.to_string()).unwrap_or_default()
    }

    impl Menus {
        pub fn start() -> Menus {
            let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            Menus(
                unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.unwrap_or_else(|error| panic!("UI Automation does not start: {error}")),
            )
        }

        fn items(&self, pid: u32) -> Option<Vec<IUIAutomationElement>> {
            let owned = unsafe {
                self.0
                    .CreatePropertyCondition(UIA_ProcessIdPropertyId, &VARIANT::from(i32::try_from(pid).ok()?))
            }
            .ok()?;
            let kind = unsafe {
                self.0
                    .CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(UIA_MenuControlTypeId.0))
            }
            .ok()?;
            let both = unsafe { self.0.CreateAndCondition(&owned, &kind) }.ok()?;
            let all = unsafe { self.0.CreateTrueCondition() }.ok()?;
            let root = unsafe { self.0.GetRootElement() }.ok()?;
            let menu = children(&root, &both).into_iter().next()?;
            Some(children(&menu, &all))
        }

        pub fn open(&self, pid: u32) -> Option<Vec<Row>> {
            let items = self.items(pid)?;
            (!items.is_empty()).then(|| {
                items
                    .iter()
                    .filter(|item| unsafe { item.CurrentControlType() }.is_ok_and(|kind| kind == UIA_MenuItemControlTypeId))
                    .map(|item| Row::Item {
                        label: name(item),
                        enabled: unsafe { item.CurrentIsEnabled() }.is_ok_and(|enabled| enabled.as_bool()),
                    })
                    .collect()
            })
        }

        pub fn choose(&self, pid: u32, label: &str) {
            let item = self
                .items(pid)
                .unwrap_or_default()
                .into_iter()
                .find(|item| name(item) == label)
                .unwrap_or_else(|| panic!("the open tray menu has no {label} item"));
            unsafe { item.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }
                .and_then(|pattern| unsafe { pattern.Invoke() })
                .unwrap_or_else(|error| panic!("UI Automation does not invoke {label}: {error}"));
        }
    }
}

#[test]
fn a_pause_holds_the_tray_and_settings_and_refuses_a_restart_until_one_engine_resumes() {
    let menus = native::Menus::start();
    let mut shell = Shell::start();
    shell.line(COLD_START, 0, |line| line.starts_with("shown "));
    let running = shell.until_engine(COLD_START, "running or stopped engine", |engine| {
        engine.phase == "Running" || engine.phase == "Stopped"
    });
    assert_eq!(running.phase, "Running", "the engine stopped before its first start finished: {running:?}");
    let first = running.engine.unwrap_or_else(|| panic!("the running engine has no pid: {running:?}"));
    assert!(shell.answers(), "the running engine does not answer doctor");
    assert_eq!(shell.tray(&menus), menu("Engine running"), "the running tray menu has other entries");

    let before = shell.seen().len();
    shell.send("settings");
    shell.line(WITHIN, before, |line| line == "shown /settings" || line.starts_with("shown /settings "));

    let before = shell.seen().len();
    shell.send("pause");
    shell.line(WITHIN, before, |line| line == "driver pause held");
    let paused = shell.until_engine(WITHIN, "paused engine", |engine| engine.phase == "Paused");
    assert_eq!(paused.engine, None, "the paused supervisor keeps an engine: {paused:?}");
    let deadline = Instant::now() + WITHIN;
    while alive(first) {
        assert!(Instant::now() < deadline, "the engine {first} outlives the pause by {WITHIN:?}");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(shell.tray(&menus), menu("Engine paused"), "the paused tray menu has other entries");

    let deadline = Instant::now() + WITHIN;
    let row = loop {
        let row = shell.recovery();
        if row.lines.get(1).and_then(Option::as_deref) == Some(PAUSED) || Instant::now() > deadline {
            break row;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(
        row.lines.get(1).and_then(Option::as_deref),
        Some(PAUSED),
        "Settings shows another recovery row while paused: {row:?}"
    );
    assert!(row.visible, "Settings hides the restart while paused: {row:?}");
    assert_eq!(row.disabled, Some(true), "Settings offers the restart while paused: {row:?}");

    let before = shell.seen().len();
    shell.send("click restart-engine");
    let settle = Instant::now() + SETTLE;
    while Instant::now() < settle {
        assert_eq!(shell.engine(), paused, "an engine starts after the click on the paused restart");
        std::thread::sleep(Duration::from_millis(100));
    }
    let seen = shell.seen();
    assert!(
        !seen[before..].iter().any(|line| line == "entered restart"),
        "the paused restart button reached the shell: {:#?}",
        &seen[before..]
    );

    let before = seen.len();
    shell.send("invoke restart");
    let answer = shell.line(WITHIN, before, |line| line.starts_with("shown probe restart "));
    let answer = shell.seen()[answer].clone();
    assert!(
        answer.ends_with(r#" refused {"refused":"not_stopped"}"#),
        "the shell admitted a restart during the pause: {answer}"
    );
    assert_eq!(shell.engine(), paused, "the refused restart left the pause");

    shell.send("resume");
    let resumed = shell.until_engine(WITHIN, "running engine after the pause", |engine| engine.phase == "Running");
    let second = resumed.engine.unwrap_or_else(|| panic!("the resumed engine has no pid: {resumed:?}"));
    assert_ne!(second, first, "the resumed engine reports the paused pid");
    assert_eq!(
        resumed.spawns,
        paused.spawns + 1,
        "the resume started another number of engines: {paused:?} then {resumed:?}"
    );
    assert!(alive(second), "the resumed engine {second} is not alive");
    let deadline = Instant::now() + WITHIN;
    while !shell.answers() {
        assert!(Instant::now() < deadline, "the resumed engine does not answer doctor within {WITHIN:?}");
        std::thread::sleep(Duration::from_millis(250));
    }
    let settle = Instant::now() + SETTLE;
    while Instant::now() < settle {
        assert_eq!(shell.engine(), resumed, "the supervisor replaced the resumed engine");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(shell.tray(&menus), menu("Engine running"), "the tray menu after the pause has other entries");
}
