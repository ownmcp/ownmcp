#![cfg(all(any(target_os = "macos", target_os = "linux", windows), feature = "custom-protocol", feature = "webview-probe"))]

use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const WITHIN: Duration = Duration::from_secs(90);

#[cfg(target_os = "macos")]
fn host_motion(on: Option<bool>) -> Option<bool> {
    let domain = ["com.apple.universalaccess", "reduceMotion"];
    let read = Command::new("defaults")
        .arg("read")
        .args(domain)
        .output()
        .ok()
        .filter(|output| output.status.success());
    let reduced = read.map(|output| String::from_utf8_lossy(&output.stdout).trim() == "1");
    if let Some(on) = on {
        let _ = Command::new("defaults")
            .arg("write")
            .args(domain)
            .args(["-bool", if on { "false" } else { "true" }])
            .status();
    }
    reduced.map(|reduced| !reduced)
}

#[cfg(windows)]
fn host_motion(on: Option<bool>) -> Option<bool> {
    let set = on.map_or(String::new(), |on| {
        format!("[W.U]::Set(0x1043, 0, [System.IntPtr]{}, 2) | Out-Null;", u8::from(on))
    });
    let script = format!(
        "Add-Type -Namespace W -Name U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SystemParametersInfo(uint a, uint b, ref bool c, uint d); [DllImport(\"user32.dll\", EntryPoint=\"SystemParametersInfoW\")] public static extern bool Set(uint a, uint b, System.IntPtr c, uint d);'; $on = $false; [W.U]::SystemParametersInfo(0x1042, 0, [ref]$on, 0) | Out-Null; {set} $on"
    );
    let output = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .ok()?;
    Some(String::from_utf8_lossy(&output.stdout).trim() == "True")
}

#[cfg(target_os = "linux")]
fn host_motion(_: Option<bool>) -> Option<bool> {
    None
}

struct Motion(Option<bool>);

impl Motion {
    fn on(ci: bool) -> Motion {
        if !ci {
            eprintln!("host motion left as it is outside CI: {:?}", host_motion(None));
            return Motion(None);
        }
        let before = host_motion(Some(true));
        eprintln!("host motion before the gate: {before:?}, now {:?}", host_motion(None));
        Motion(before)
    }
}

impl Drop for Motion {
    fn drop(&mut self) {
        if let Some(before) = self.0 {
            host_motion(Some(before));
        }
    }
}

fn closing_passes(report: &Value, ci: bool) -> bool {
    let near = |pointer: &str, wanted: f64| {
        report
            .pointer(pointer)
            .and_then(Value::as_f64)
            .is_some_and(|found| (found - wanted).abs() <= 1.0)
    };
    let between = report["between"].as_u64();
    let moved = if report["reduced"] == true {
        !ci && between == Some(0)
    } else {
        between.is_some_and(|frames| frames >= 1)
    };
    let sidebar = report["sidebar"].as_f64().filter(|width| *width > 0.0);
    moved && sidebar.is_some_and(|width| near("/open/x", width)) && near("/closed/x", 0.0)
}

#[test]
fn the_closing_check_takes_a_reduced_host_only_outside_ci() {
    let report =
        |reduced: bool, between: u64| serde_json::json!({ "reduced": reduced, "between": between, "sidebar": 256, "open": { "x": 256 }, "closed": { "x": 0 } });
    let verdicts = [
        (report(false, 4), true),
        (report(false, 4), false),
        (report(false, 0), false),
        (report(true, 0), false),
        (report(true, 0), true),
        (report(true, 3), false),
    ]
    .map(|(found, ci)| closing_passes(&found, ci));
    assert_eq!(verdicts, [true, true, false, true, false, false]);
}

fn report_line(name: &str, value: &Value) {
    println!("gate-report {name} {value}");
}

struct Shell {
    child: Child,
    input: ChildStdin,
    lines: Arc<Mutex<Vec<String>>>,
}

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn launch(home: &Path, args: &[&str], driver: bool) -> Child {
    let mut command = Command::new(SHELL);
    command
        .args(args)
        .env("HOME", home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
        .stdout(Stdio::null());
    if driver {
        command.env("OWNMCP_PROBE_MODE", "driver").stdin(Stdio::piped()).stderr(Stdio::piped());
    } else {
        command.stdin(Stdio::null()).stderr(Stdio::null());
    }
    command.spawn().unwrap_or_else(|error| panic!("the shell does not start: {error}"))
}

impl Shell {
    fn start(home: &Path, args: &[&str]) -> Shell {
        let mut child = launch(home, args, true);
        let input = child.stdin.take().unwrap_or_else(|| panic!("the shell has no stdin"));
        let stderr = child.stderr.take().unwrap_or_else(|| panic!("the shell has no stderr"));
        let lines = Arc::new(Mutex::new(Vec::new()));
        let written = Arc::clone(&lines);
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                written.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(line);
            }
        });
        Shell { child, input, lines }
    }

    fn pid(&self) -> u32 {
        self.child.id()
    }

    fn seen(&self) -> Vec<String> {
        self.lines.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn line(&self, within: Duration, after: usize, wanted: impl Fn(&str) -> bool) -> String {
        let deadline = Instant::now() + within;
        loop {
            if let Some(line) = self.seen().iter().skip(after).find(|line| wanted(line)) {
                return line.clone();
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

    fn shown(&self, after: usize, location: &str) {
        let wanted = format!("shown {location}");
        self.line(COLD_START, after, |line| line == wanted || line.starts_with(&format!("{wanted} ")));
    }

    fn reported(&self, after: usize, name: &str) -> Value {
        let prefix = format!("shown gate {name} ");
        let line = self.line(WITHIN, after, |line| line.starts_with(&prefix));
        let value: Value = serde_json::from_str(&line[prefix.len()..]).unwrap_or_else(|error| panic!("the gate {name} answered {line}: {error}"));
        report_line(name, &value);
        value
    }

    fn gate(&mut self, name: &str) -> Value {
        let before = self.seen().len();
        self.send(&format!("gate {name}"));
        self.reported(before, name)
    }

    fn scene(&mut self) -> Value {
        let before = self.seen().len();
        self.send("gate scene");
        self.reported(before, "ready")
    }

    fn windows(&mut self) -> u64 {
        let before = self.seen().len();
        self.send("windows");
        let line = self.line(WITHIN, before, |line| line.starts_with("driver windows "));
        line["driver windows ".len()..]
            .parse()
            .unwrap_or_else(|error| panic!("the driver answered {line}: {error}"))
    }

    fn engine(&mut self) -> Value {
        let before = self.seen().len();
        self.send("engine");
        let line = self.line(WITHIN, before, |line| line.starts_with("driver engine "));
        serde_json::from_str(&line["driver engine ".len()..]).unwrap_or_else(|error| panic!("the driver answered {line}: {error}"))
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct NetworkProcess {
    pid: u32,
    start: u64,
}

#[cfg(target_os = "linux")]
impl NetworkProcess {
    fn read(pid: u32) -> Option<(NetworkProcess, u32)> {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let (name, fields) = stat.rsplit_once(')')?;
        let fields: Vec<&str> = fields.split_whitespace().collect();
        let live = name.split_once('(')?.1.starts_with("WebKitNetwork") && fields.first() != Some(&"Z");
        let start = fields.get(19)?.parse().ok()?;
        live.then_some((NetworkProcess { pid, start }, fields.get(1)?.parse().ok()?))
    }

    fn of(shell: &Shell) -> NetworkProcess {
        let found: Vec<NetworkProcess> = std::fs::read_dir("/proc")
            .unwrap_or_else(|error| panic!("/proc is unreadable: {error}"))
            .filter_map(|entry| NetworkProcess::read(entry.ok()?.file_name().to_str()?.parse().ok()?))
            .filter_map(|(process, parent)| (parent == shell.pid()).then_some(process))
            .collect();
        match found.as_slice() {
            [process] => *process,
            _ => panic!("the shell {} has {found:?} in place of one WebKit network process", shell.pid()),
        }
    }

    fn ended(self) {
        let deadline = Instant::now() + WITHIN;
        while NetworkProcess::read(self.pid).is_some_and(|(process, _)| process == self) {
            assert!(
                Instant::now() < deadline,
                "the WebKit network process {self:?} of the closed shell still runs after {WITHIN:?}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

#[cfg(target_os = "linux")]
fn reopen(shell: Shell, home: &Path, location: &str) -> Shell {
    let network = NetworkProcess::of(&shell);
    drop(shell);
    network.ended();
    let shell = Shell::start(home, &[]);
    let first = shell.line(COLD_START, 0, |line| line.starts_with("shown /"));
    assert_eq!(first.split(' ').nth(1), Some(location), "the reopened shell first reports {first}");
    shell
}

#[cfg(not(target_os = "linux"))]
fn reopen(shell: Shell, home: &Path, location: &str) -> Shell {
    drop(shell);
    let shell = Shell::start(home, &[]);
    shell.shown(0, location);
    shell
}

fn capture(name: &str) {
    let Some(directory) = std::env::var_os("OWNMCP_GATE_SHOTS").map(PathBuf::from) else {
        return;
    };
    std::fs::create_dir_all(&directory).unwrap_or_else(|error| panic!("{} is not writable: {error}", directory.display()));
    let path = directory.join(format!("{name}.png"));
    std::thread::sleep(Duration::from_millis(500));
    #[cfg(target_os = "macos")]
    let status = Command::new("screencapture").args(["-x", "-o"]).arg(&path).status();
    #[cfg(windows)]
    let status = Command::new("powershell")
        .args(["-NoProfile", "-Command"])
        .arg(format!(
            "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; [System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $i.Save('{}')",
            path.display()
        ))
        .status();
    #[cfg(target_os = "linux")]
    let status = Command::new("import").args(["-window", "root"]).arg(&path).status();
    report_line(
        "capture",
        &serde_json::json!({ "name": name, "saved": status.is_ok_and(|status| status.success()) && path.exists() }),
    );
}

fn native_focus(pid: u32, name: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let focus = native::focused(pid);
        let named = focus.get("name").and_then(Value::as_str).is_some_and(|found| found.contains(name));
        if Instant::now() > deadline || (named && focus["role"] == native::HEADING) {
            return focus;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn kill(pid: u64) {
    #[cfg(unix)]
    {
        let _ = i32::try_from(pid).map(|pid| unsafe { libc::kill(pid, libc::SIGKILL) });
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

fn home() -> PathBuf {
    let scratch = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
    let home = scratch.join(format!("ownmcp-gate-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
    home
}

fn forward(home: &Path, link: &str) {
    let mut second = launch(home, &[link], false);
    let deadline = Instant::now() + WITHIN;
    while second.try_wait().ok().flatten().is_none() {
        assert!(Instant::now() < deadline, "the second instance with {link} does not leave");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn expect(name: &str, value: &Value, pointer: &str, wanted: &Value, failures: &mut Vec<String>) {
    let found = value.pointer(pointer).unwrap_or(&Value::Null);
    if found != wanted {
        failures.push(format!("{name} {pointer}: {found} where {wanted} was expected"));
    }
}

fn check(name: &str, passed: bool, detail: &Value, failures: &mut Vec<String>) {
    if !passed {
        failures.push(format!("{name}: {detail}"));
    }
}

#[test]
fn the_effect_ui_slice_passes_every_gate_criterion_in_the_system_webview() {
    let ci = std::env::var_os("CI").is_some();
    let _motion = Motion::on(ci);
    let home = home();
    let mut failures = Vec::new();
    let mut shell = Shell::start(&home, &["ownmcp://inbox/m0007"]);
    shell.shown(0, "/inbox/m0007");
    report_line("deep-link-cold", &Value::String("/inbox/m0007".into()));

    let before = shell.seen().len();
    forward(&home, "ownmcp://app/board");
    shell.shown(before, "/app/board");
    let before = shell.seen().len();
    forward(&home, "ownmcp://settings");
    shell.shown(before, "/settings");
    report_line("deep-link-warm", &serde_json::json!(["/app/board", "/settings"]));

    shell.send("focus");
    let announce = shell.gate("announce");
    expect("announce", &announce, "/active/tag", &"h1".into(), &mut failures);
    expect("announce", &announce, "/active/text", &"Settings".into(), &mut failures);
    expect("announce", &announce, "/live", &"Settings".into(), &mut failures);
    let focus = native_focus(shell.pid(), "Settings");
    report_line("announce-native", &focus);
    check(
        "announce-native",
        focus.get("name").and_then(Value::as_str).is_some_and(|name| name.contains("Settings")) && focus["role"] == native::HEADING,
        &focus,
        &mut failures,
    );

    let keys = shell.gate("keys");
    let focused: Vec<Value> = keys["steps"]
        .as_array()
        .map(|steps| steps.iter().map(|step| step["focused"].clone()).collect())
        .unwrap_or_default();
    check(
        "keys",
        focused == ["m0002", "m0003", "m0004", "m0500", "m0001", "m0009"].map(Value::from),
        &keys,
        &mut failures,
    );
    expect("keys", &keys, "/opened", &"/inbox/m0009".into(), &mut failures);
    expect("keys", &keys, "/selected", &"m0009".into(), &mut failures);

    let gap = shell.gate("gap");
    expect("gap", &gap, "/reloads", &1.into(), &mut failures);
    expect("gap", &gap, "/skippedShown", &true.into(), &mut failures);
    check("gap", gap["clientRevision"] == gap["revision"], &gap, &mut failures);

    let uncertain = shell.gate("uncertain");
    expect("uncertain", &uncertain, "/kept/badge", &"Not confirmed: read".into(), &mut failures);
    expect("uncertain", &uncertain, "/afterReload", &true.into(), &mut failures);
    expect("uncertain", &uncertain, "/retried", &true.into(), &mut failures);
    expect("uncertain", &uncertain, "/server", &false.into(), &mut failures);

    let apps = shell.gate("apps");
    expect("apps", &apps, "/fromLauncher/location", &"/app/board".into(), &mut failures);
    expect("apps", &apps, "/fromLauncher/surface", &true.into(), &mut failures);
    expect("apps", &apps, "/fromLauncher/sidebar", &"collapsed".into(), &mut failures);
    expect("apps", &apps, "/fromSidebar/location", &"/app/follow-ups".into(), &mut failures);
    expect("apps", &apps, "/fromSidebar/surface", &true.into(), &mut failures);
    expect("apps", &apps, "/reachable", &true.into(), &mut failures);
    let windows = shell.windows();
    report_line("apps-windows", &windows.into());
    check("apps", windows == 1, &windows.into(), &mut failures);

    let full = shell.gate("fullscreen");
    expect("fullscreen", &full, "/controls", &serde_json::json!(["trigger"]), &mut failures);
    expect("fullscreen", &full, "/named", &0.into(), &mut failures);
    let filled = full["insetWidth"]
        .as_f64()
        .zip(full["viewport"].as_f64())
        .is_some_and(|(inset, viewport)| inset >= viewport - 16.0);
    check(
        "fullscreen",
        filled && full["sidebarShown"] == false && full["widthAfter"].as_f64() > full["widthBefore"].as_f64(),
        &full,
        &mut failures,
    );

    let closing = shell.gate("closing");
    check("closing", closing_passes(&closing, ci), &closing, &mut failures);

    let mut kills = 0;
    let parked = loop {
        let engine = shell.engine();
        if engine["phase"] == "Stopped" {
            break engine;
        }
        if let Some(pid) = engine["engine"].as_u64().filter(|_| engine["phase"] == "Running") {
            kill(pid);
            kills += 1;
            let deadline = Instant::now() + WITHIN;
            while shell.engine()["engine"].as_u64() == Some(pid) {
                assert!(Instant::now() < deadline, "the killed engine {pid} stays listed");
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        assert!(kills <= 20, "the supervisor never parked the engine after {kills} kills");
        std::thread::sleep(Duration::from_millis(20));
    };
    shell.send("size 1000 680");
    shell.gate("settings");
    capture("settings-stopped");
    let recover = shell.gate("recover");
    shell.gate("settings");
    capture("settings");
    let deadline = Instant::now() + Duration::from_secs(10);
    let after = loop {
        let engine = shell.engine();
        if engine["phase"] == "Running" || Instant::now() > deadline {
            break engine;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    check(
        "recover",
        after["phase"] == "Running" && after["spawns"].as_u64() > parked["spawns"].as_u64(),
        &after,
        &mut failures,
    );
    report_line("recover-engine", &serde_json::json!({ "kills": kills, "parked": parked, "after": after }));
    expect("recover", &recover, "/recovered", &true.into(), &mut failures);
    check(
        "recover",
        recover["stopped"].as_array().is_some_and(|lines| {
            lines
                .iter()
                .any(|line| line.as_str().is_some_and(|line| line.starts_with("The engine stopped")))
        }),
        &recover,
        &mut failures,
    );

    let prepared = shell.gate("prepare-reopen");
    capture("inbox");
    expect("prepare-reopen", &prepared, "/location", &"/inbox/m0003".into(), &mut failures);
    expect("prepare-reopen", &prepared, "/sidebar", &"expanded".into(), &mut failures);
    let mut shell = reopen(shell, &home, "/inbox/m0003");
    let reopened = shell.gate("reopened");
    expect("reopened", &reopened, "/location", &"/inbox/m0003".into(), &mut failures);
    expect("reopened", &reopened, "/sidebar", &prepared["sidebar"], &mut failures);
    expect("reopened", &reopened, "/intent", &"Not confirmed: unread".into(), &mut failures);
    expect("reopened", &reopened, "/app", &"collapsed".into(), &mut failures);

    let revoke = shell.gate("revoke");
    expect("revoke", &revoke, "/rowsAtNextFrame", &0.into(), &mut failures);
    expect("revoke", &revoke, "/subjectsAtNextFrame", &0.into(), &mut failures);
    expect("revoke", &revoke, "/revokedShown", &true.into(), &mut failures);
    expect("revoke", &revoke, "/subscribersAtNextFrame", &0.into(), &mut failures);
    expect("revoke", &revoke, "/intentsBefore", &1.into(), &mut failures);
    expect("revoke", &revoke, "/intentsAtNextFrame", &0.into(), &mut failures);
    check("revoke", revoke["rowsBefore"].as_u64().is_some_and(|rows| rows > 0), &revoke, &mut failures);

    let ready = shell.scene();
    expect("scene", &ready, "/path", &"/scene.html".into(), &mut failures);
    let overrides = shell.gate("overrides");
    expect("overrides", &overrides, "/still/property", &"none".into(), &mut failures);
    expect("overrides", &overrides, "/still/duration", &"0s".into(), &mut failures);
    expect("overrides", &overrides, "/tinted/background", &"rgb(18, 52, 86)".into(), &mut failures);
    expect(
        "overrides",
        &overrides,
        "/sidebar/property",
        &"left, right, width, opacity, translate, visibility".into(),
        &mut failures,
    );
    expect("overrides", &overrides, "/sidebar/width", &"317px".into(), &mut failures);
    expect("overrides", &overrides, "/sidebar/duration", &"0.5s".into(), &mut failures);
    expect("overrides", &overrides, "/sidebar/timing", &"linear".into(), &mut failures);
    check(
        "overrides",
        overrides["tokens"]["property"]
            .as_str()
            .is_some_and(|property| property.contains("background-color"))
            && overrides["recipe"] == overrides["tokens"],
        &overrides,
        &mut failures,
    );
    let fonts = shell.gate("fonts");
    capture("scene");
    expect("fonts", &fonts, "/faces", &serde_json::json!(["loaded"]), &mut failures);
    check(
        "fonts",
        fonts["labels"]
            .as_array()
            .is_some_and(|labels| labels.len() == 4 && labels.iter().all(|label| label["painted"] == "Geist")),
        &fonts,
        &mut failures,
    );
    check(
        "fonts",
        fonts["reference"].is_string() && fonts["missing"] == serde_json::json!([]),
        &fonts,
        &mut failures,
    );

    drop(shell);
    let _ = std::fs::remove_dir_all(&home);
    assert!(failures.is_empty(), "failed gate criteria: {failures:#?}");
}

#[cfg(target_os = "macos")]
mod native {
    use serde_json::Value;

    pub const HEADING: &str = "AXHeading";
    use std::ffi::c_void;

    type Ref = *const c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXUIElementCreateApplication(pid: i32) -> Ref;
        fn AXUIElementCopyAttributeValue(element: Ref, attribute: Ref, value: *mut Ref) -> i32;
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
                .unwrap_or_else(|| panic!("Core Foundation refuses {text}"))
        }

        fn attribute(&self, name: &str) -> Option<Owned> {
            let mut value = std::ptr::null();
            let error = unsafe { AXUIElementCopyAttributeValue(self.0, Owned::string(name).0, &mut value) };
            if error == 0 { Owned::new(value) } else { None }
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

        fn list(&self, name: &str) -> Vec<Owned> {
            let Some(array) = self.attribute(name).filter(|array| unsafe { CFGetTypeID(array.0) == CFArrayGetTypeID() }) else {
                return Vec::new();
            };
            (0..unsafe { CFArrayGetCount(array.0) })
                .filter_map(|index| Owned::new(unsafe { CFRetain(CFArrayGetValueAtIndex(array.0, index)) }))
                .collect()
        }

        fn label(&self, depth: usize) -> String {
            let own = ["AXTitle", "AXDescription", "AXValue"].map(|name| self.text(name).unwrap_or_default());
            if let Some(found) = own.into_iter().find(|field| !field.is_empty()) {
                return found;
            }
            if depth == 0 {
                return String::new();
            }
            self.list("AXChildren").iter().map(|child| child.label(depth - 1)).collect::<Vec<_>>().join("")
        }

        fn retained(&self) -> Option<Owned> {
            Owned::new(unsafe { CFRetain(self.0) })
        }

        fn focused(&self, depth: usize, budget: &mut usize) -> Option<Owned> {
            if *budget == 0 || depth > 40 {
                return None;
            }
            *budget -= 1;
            if let Some(found) = self.list("AXChildren").iter().find_map(|child| child.focused(depth + 1, budget)) {
                return Some(found);
            }
            (self.flag("AXFocused") == Some(true) && self.text("AXRole").as_deref() != Some("AXWindow"))
                .then(|| self.retained())
                .flatten()
        }
    }

    pub fn focused(pid: u32) -> Value {
        assert!(unsafe { AXIsProcessTrusted() }, "the test process has no accessibility access");
        let Some(application) = i32::try_from(pid).ok().and_then(|pid| Owned::new(unsafe { AXUIElementCreateApplication(pid) })) else {
            return Value::Null;
        };
        let roots = application
            .attribute("AXFocusedUIElement")
            .map_or_else(|| application.list("AXWindows"), |element| vec![element]);
        let mut budget = 5_000;
        let Some(found) = roots.iter().find_map(|root| root.focused(0, &mut budget).or_else(|| root.retained())) else {
            return serde_json::json!({ "error": "no focused element", "roots": roots.len() });
        };
        let element = match found.text("AXRole").as_deref() {
            Some("AXScrollArea" | "AXWebArea") => found.attribute("AXFocusedUIElement").unwrap_or(found),
            _ => found,
        };
        serde_json::json!({ "role": element.text("AXRole"), "name": element.label(3) })
    }
}

#[cfg(windows)]
mod native {
    use serde_json::Value;

    pub const HEADING: &str = "heading";
    use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
    use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};

    pub fn focused(_pid: u32) -> Value {
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let automation: IUIAutomation =
            unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.unwrap_or_else(|error| panic!("UI Automation does not start: {error}"));
        match unsafe { automation.GetFocusedElement() } {
            Ok(element) => serde_json::json!({
                "name": unsafe { element.CurrentName() }.map(|name| name.to_string()).unwrap_or_default(),
                "control": unsafe { element.CurrentControlType() }.map(|kind| kind.0).unwrap_or_default(),
                "process": unsafe { element.CurrentProcessId() }.unwrap_or_default(),
                "class": unsafe { element.CurrentClassName() }.map(|name| name.to_string()).unwrap_or_default(),
                "role": unsafe { element.CurrentAriaRole() }.map(|role| role.to_string()).unwrap_or_default(),
            }),
            Err(error) => serde_json::json!({ "error": error.to_string() }),
        }
    }
}

#[cfg(target_os = "linux")]
mod native {
    use serde_json::Value;

    pub const HEADING: &str = "heading";
    use std::time::Duration;
    use zbus::blocking::Connection;
    use zbus::zvariant::{OwnedObjectPath, OwnedValue};

    type Node = (String, OwnedObjectPath);

    const FOCUSED: u64 = 1 << 12;

    const HEADING_ROLE: u32 = 83;

    struct Atspi(Connection);

    impl Atspi {
        fn connect() -> Option<Atspi> {
            let session = Connection::session().ok()?;
            let address: String = session
                .call_method(Some("org.a11y.Bus"), "/org/a11y/bus", Some("org.a11y.Bus"), "GetAddress", &())
                .and_then(|reply| reply.body().deserialize())
                .ok()?;
            zbus::blocking::connection::Builder::address(address.as_str())
                .and_then(|builder| builder.method_timeout(Duration::from_secs(5)).build())
                .ok()
                .map(Atspi)
        }

        fn call<T: serde::de::DeserializeOwned + zbus::zvariant::Type>(
            &self,
            (bus, path): &Node,
            interface: &str,
            method: &str,
            body: &(impl serde::Serialize + zbus::zvariant::DynamicType),
        ) -> Option<T> {
            self.0
                .call_method(Some(bus.as_str()), path, Some(interface), method, body)
                .and_then(|reply| reply.body().deserialize())
                .ok()
        }

        fn children(&self, node: &Node) -> Vec<Node> {
            self.call(node, "org.a11y.atspi.Accessible", "GetChildren", &()).unwrap_or_default()
        }

        fn property(&self, node: &Node, name: &str) -> String {
            self.call::<OwnedValue>(node, "org.freedesktop.DBus.Properties", "Get", &("org.a11y.atspi.Accessible", name))
                .and_then(|value| String::try_from(value).ok())
                .unwrap_or_default()
        }

        fn parent(&self, node: &Node) -> Option<Node> {
            self.call::<OwnedValue>(node, "org.freedesktop.DBus.Properties", "Get", &("org.a11y.atspi.Accessible", "Parent"))
                .and_then(|value| Node::try_from(value).ok())
        }

        fn is_inside(&self, node: &Node, application: &Node) -> bool {
            std::iter::successors(Some(node.clone()), |node| self.parent(node))
                .take(40)
                .any(|node| node.0 == application.0)
        }

        fn states(&self, node: &Node) -> u64 {
            self.call::<Vec<u32>>(node, "org.a11y.atspi.Accessible", "GetState", &())
                .unwrap_or_default()
                .iter()
                .rev()
                .fold(0, |states, word| states << 32 | u64::from(*word))
        }

        fn role(&self, node: &Node) -> String {
            let named = self.call::<String>(node, "org.a11y.atspi.Accessible", "GetRoleName", &()).unwrap_or_default();
            match (named.as_str(), self.call::<u32>(node, "org.a11y.atspi.Accessible", "GetRole", &())) {
                ("", Some(HEADING_ROLE)) => HEADING.to_owned(),
                ("", Some(number)) => format!("role {number}"),
                _ => named,
            }
        }

        fn pid(&self, node: &Node) -> Option<u32> {
            self.0
                .call_method(
                    Some("org.freedesktop.DBus"),
                    "/org/freedesktop/DBus",
                    Some("org.freedesktop.DBus"),
                    "GetConnectionUnixProcessID",
                    &(node.0.as_str(),),
                )
                .and_then(|reply| reply.body().deserialize())
                .ok()
        }

        fn focused(&self, node: &Node, depth: usize, budget: &mut usize) -> Option<Node> {
            if depth > 40 || *budget == 0 {
                return None;
            }
            *budget -= 1;
            if let Some(found) = self.children(node).iter().find_map(|child| self.focused(child, depth + 1, budget)) {
                return Some(found);
            }
            (self.states(node) & FOCUSED != 0 && !self.property(node, "Name").is_empty()).then(|| node.clone())
        }
    }

    pub fn focused(pid: u32) -> Value {
        let Some(atspi) = Atspi::connect() else {
            return serde_json::json!({ "error": "no accessibility bus" });
        };
        let root = (
            "org.a11y.atspi.Registry".to_owned(),
            OwnedObjectPath::try_from("/org/a11y/atspi/accessible/root").unwrap_or_else(|error| panic!("{error}")),
        );
        let applications = atspi.children(&root);
        let names: Vec<String> = applications
            .iter()
            .map(|node| format!("{} {:?}", atspi.property(node, "Name"), atspi.pid(node)))
            .collect();
        let mut budget = 20_000;
        for application in applications
            .iter()
            .filter(|node| atspi.pid(node).is_some_and(|found| found == pid) || atspi.property(node, "Name").contains("ownmcp"))
        {
            if let Some(node) = atspi.focused(application, 0, &mut budget) {
                if !atspi.is_inside(&node, application) {
                    return serde_json::json!({ "error": "the focused node names no window of the app" });
                }
                return serde_json::json!({ "name": atspi.property(&node, "Name"), "role": atspi.role(&node) });
            }
        }
        serde_json::json!({ "error": "no focused node", "applications": names })
    }
}
