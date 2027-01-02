#![cfg(windows)]

use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::channel;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use webview2_com::Microsoft::Web::WebView2::Win32::CreateCoreWebView2EnvironmentWithOptions;
use webview2_com::{CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler};
use windows::Win32::Foundation::{E_UNEXPECTED, HANDLE};
use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};
use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject};
use windows::Win32::UI::WindowsAndMessaging::{DispatchMessageW, GetMessageW, HWND_MESSAGE, MSG};
use windows::core::{HSTRING, PCWSTR};
use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
use windows_sys::Win32::System::Threading::{
    CreateMutexW, OpenMutexW, OpenProcess, PROCESS_SUSPEND_RESUME, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, SYNCHRONIZATION_SYNCHRONIZE, TerminateProcess,
    WaitForSingleObject,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, GetShellWindow, GetWindowThreadProcessId, PostMessageW, WM_CLOSE};
use windows_sys::w;

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
static ONE_APP: Mutex<()> = Mutex::new(());

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtSuspendProcess(process: RawHandle) -> i32;
    fn NtResumeProcess(process: RawHandle) -> i32;
}

fn one_app() -> MutexGuard<'static, ()> {
    assert!(
        std::env::var_os("CI").is_some(),
        "this test starts OwnMCP in the account of the person who runs it. Run it in CI."
    );
    ONE_APP.lock().unwrap_or_else(PoisonError::into_inner)
}

fn powershell(script: &str) -> String {
    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("OWNMCP_TEST_SHELL", SHELL)
        .output()
        .expect("PowerShell runs");
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

struct Apps;

impl Apps {
    fn arguments() -> Vec<String> {
        powershell("Get-CimInstance Win32_Process | Where-Object ExecutablePath -eq $env:OWNMCP_TEST_SHELL | ForEach-Object CommandLine")
            .lines()
            .map(|line| line.replace(SHELL, "").replace('"', "").trim().to_owned())
            .collect()
    }
}

impl Drop for Apps {
    fn drop(&mut self) {
        powershell(
            "Get-CimInstance Win32_Process | Where-Object ExecutablePath -eq $env:OWNMCP_TEST_SHELL | ForEach-Object { taskkill.exe /F /T /PID $_.ProcessId } | Out-Null
            $deadline = (Get-Date).AddSeconds(30)
            while ((Get-Date) -lt $deadline -and (Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'ownmcp.exe', 'ownmcp-engine.exe' -or ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like '*dev.ownmcp.desktop*') })) { Start-Sleep -Milliseconds 100 }
            exit 0",
        );
    }
}

struct Suspended(OwnedHandle);

impl Suspended {
    fn explorer() -> Self {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(GetShellWindow(), &mut pid) };
        Self::process(pid)
    }

    fn process(pid: u32) -> Self {
        let process = unsafe { OpenProcess(PROCESS_SUSPEND_RESUME | PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
        assert!(!process.is_null(), "process {pid} cannot be opened");
        let suspended = Self(unsafe { OwnedHandle::from_raw_handle(process) });
        assert_eq!(unsafe { NtSuspendProcess(suspended.0.as_raw_handle()) }, 0, "process {pid} cannot be suspended");
        suspended
    }

    fn has_ended(&self) -> bool {
        unsafe { WaitForSingleObject(self.0.as_raw_handle(), 0) == WAIT_OBJECT_0 }
    }

    fn end(self) {
        assert_ne!(
            unsafe { TerminateProcess(self.0.as_raw_handle(), 1) },
            0,
            "the suspended process cannot be ended"
        );
    }
}

impl Drop for Suspended {
    fn drop(&mut self) {
        unsafe { NtResumeProcess(self.0.as_raw_handle()) };
    }
}

fn start(arguments: &[&str]) -> Child {
    start_with_a_window_within(Duration::from_secs(60), arguments)
}

fn start_with_a_window_within(limit: Duration, arguments: &[&str]) -> Child {
    start_writing_to(Stdio::inherit(), limit, arguments)
}

fn start_writing_to(errors: Stdio, limit: Duration, arguments: &[&str]) -> Child {
    Command::new(SHELL)
        .args(arguments)
        .env("OWNMCP_TEST_WINDOW_WITHIN_MS", limit.as_millis().to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(errors)
        .spawn()
        .expect("the app starts")
}

fn has_an_engine(app: u32) -> bool {
    powershell(&format!(
        "@(Get-CimInstance Win32_Process | Where-Object {{ $_.ParentProcessId -eq {app} -and $_.Name -eq 'ownmcp-engine.exe' }}).Count"
    )) == "1"
}

#[test]
fn the_app_that_an_assistant_starts_stays_when_the_assistant_ends_its_job() {
    let _one = one_app();
    let apps = Apps;
    let job = unsafe { CreateJobObjectW(None, None) }.expect("a job");
    let mut started = start(&["--background", "--by-assistant", "--through-explorer"]);
    unsafe { AssignProcessToJobObject(job, HANDLE(started.as_raw_handle())) }.expect("the app is in the job");
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut ended = None;
    while ended.is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
        ended = started.try_wait().expect("the app can be awaited");
    }
    unsafe { TerminateJobObject(job, 1) }.expect("the job ends");
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(
        (ended.map(|status| status.success()), Apps::arguments()),
        (Some(true), vec!["--background --by-assistant".to_owned()])
    );
    drop(apps);
}

#[test]
fn the_app_that_an_assistant_starts_runs_by_itself_and_alone_when_explorer_does_not_answer() {
    let _one = one_app();
    let apps = Apps;
    let explorer = Suspended::explorer();
    let mut started = start(&["--background", "--by-assistant", "--through-explorer"]);
    let deadline = Instant::now() + Duration::from_secs(90);
    let mut engine = false;
    while !engine && Instant::now() < deadline && started.try_wait().expect("the app can be awaited").is_none() {
        engine = has_an_engine(started.id());
    }
    drop(explorer);
    std::thread::sleep(Duration::from_secs(5));
    assert_eq!(
        (engine, Apps::arguments()),
        (true, vec!["--background --by-assistant --through-explorer".to_owned()])
    );
    drop(apps);
}

fn wait_for_the_engine_of(app: &mut Child) {
    let deadline = Instant::now() + Duration::from_secs(90);
    while !has_an_engine(app.id()) {
        assert_eq!(app.try_wait().expect("the app can be awaited"), None, "the app ended without an engine");
        assert!(Instant::now() < deadline, "the app started no engine");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn wait_until(what: &str, mut holds: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(90);
    while !holds() {
        assert!(Instant::now() < deadline, "{what} did not happen, the apps are {:?}", Apps::arguments());
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn message_box() -> windows_sys::Win32::Foundation::HWND {
    let title: Vec<u16> = "OwnMCP cannot start\0".encode_utf16().collect();
    unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) }
}

#[test]
fn a_start_that_the_running_app_does_not_answer_shows_one_message_box_and_a_background_start_shows_none() {
    let _one = one_app();
    let apps = Apps;
    let mut first = start(&["--background"]);
    wait_for_the_engine_of(&mut first);
    let hanging = Suspended::process(first.id());
    let code = |arguments: &[&str]| start(arguments).wait().expect("the start can be awaited").code();

    assert_eq!(code(&["--background"]), Some(4));
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!((message_box().is_null(), Apps::arguments()), (true, vec!["--background".to_owned()]));

    assert_eq!(code(&["ownmcp://settings"]), Some(4));
    wait_until("the message box", || !message_box().is_null());
    std::thread::sleep(Duration::from_secs(2));
    let mut running = Apps::arguments();
    running.sort();
    assert_eq!(running, ["--background", "--tell"]);
    assert_eq!(powershell("@(Get-Process ownmcp-engine -ErrorAction SilentlyContinue).Count"), "1");

    assert_ne!(unsafe { PostMessageW(message_box(), WM_CLOSE, 0, 0) }, 0, "the message box cannot be closed");
    wait_until("the end of the message box", || Apps::arguments() == ["--background"]);
    drop(hanging);
    drop(apps);
}

const MUTEX: windows_sys::core::PCWSTR = w!("dev.ownmcp.desktop-sim");

fn runs_as_the_one_app() -> (bool, bool) {
    let mutex = unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, MUTEX) };
    let window = unsafe { FindWindowW(w!("dev.ownmcp.desktop-sic"), w!("dev.ownmcp.desktop-siw")) };
    let held = !mutex.is_null();
    if held {
        drop(unsafe { OwnedHandle::from_raw_handle(mutex) });
    }
    (held, !window.is_null())
}

fn mutex_without_a_window() -> OwnedHandle {
    let mutex = unsafe { CreateMutexW(std::ptr::null(), 0, MUTEX) };
    assert!(!mutex.is_null(), "the mutex cannot be opened");
    unsafe { OwnedHandle::from_raw_handle(mutex) }
}

fn wait_for_the_last_app() -> Vec<String> {
    wait_until("the end of every other start", || Apps::arguments().len() < 2);
    Apps::arguments()
}

#[test]
fn starts_beside_an_ending_app_leave_exactly_one_app() {
    let _one = one_app();
    let apps = Apps;
    let mut ending = start(&["--background"]);
    wait_for_the_engine_of(&mut ending);
    assert_eq!(runs_as_the_one_app(), (true, true));
    let mut held = Some(mutex_without_a_window());
    ending.kill().expect("the app ends");
    ending.wait().expect("the app can be awaited");
    for round in 0..36 {
        if round == 24 {
            assert_eq!(runs_as_the_one_app(), (true, false));
            held.take();
        }
        start(&["--background"]);
        std::thread::sleep(Duration::from_millis(500));
    }
    assert_eq!(wait_for_the_last_app(), ["--background"]);
    wait_until("the engine of the one app", || engines() == "1");
    let beside = start(&["ownmcp://settings"]).wait().expect("the start can be awaited");
    assert_eq!(beside.code(), Some(0));
    drop(apps);
}

#[test]
fn starts_at_once_after_an_ending_app_become_one_app_with_every_link() {
    let _one = one_app();
    let apps = Apps;
    let folder = tempfile::tempdir().expect("a folder");
    let errors = folder.path().join("errors.txt");
    let file = std::fs::OpenOptions::new().create(true).append(true).open(&errors).expect("a file");
    let held = mutex_without_a_window();
    let mut starts: Vec<Child> = (0..8)
        .map(|_| {
            let errors = file.try_clone().expect("the file twice");
            start_writing_to(errors.into(), Duration::from_secs(60), &["ownmcp://settings"])
        })
        .collect();
    std::thread::sleep(Duration::from_secs(3));
    let mut ended = || {
        let codes = starts.iter_mut().filter_map(|start| start.try_wait().expect("the start can be awaited"));
        codes.map(|status| status.code()).collect::<Vec<_>>()
    };
    assert_eq!(ended(), [], "a start ended while it had to wait");
    drop(held);
    wait_until("the end of seven starts", || ended().len() > 6);
    assert_eq!(ended()[..7], [Some(0); 7]);
    assert_eq!(wait_for_the_last_app(), ["ownmcp://settings"]);
    let written = std::fs::read_to_string(&errors).expect("the errors");
    let links: Vec<&str> = written
        .lines()
        .filter(|line| line.starts_with("admitted ") || line.starts_with("refused "))
        .collect();
    assert_eq!(links, (1..=8).map(|number| format!("admitted {number}")).collect::<Vec<_>>(), "{written}");
    wait_until("the engine of the one app", || engines() == "1");
    drop(apps);
}

#[test]
fn a_start_beside_an_app_that_never_ends_tells_a_person_and_stays_silent_in_the_background() {
    let _one = one_app();
    let apps = Apps;
    let held = mutex_without_a_window();
    let code = |arguments: &[&str]| start(arguments).wait().expect("the start can be awaited").code();
    assert_eq!(code(&["--background"]), Some(4));
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!((message_box().is_null(), Apps::arguments()), (true, vec![]));

    assert_eq!(code(&["ownmcp://settings"]), Some(4));
    wait_until("the message box", || !message_box().is_null());
    assert_eq!(Apps::arguments(), ["--tell"]);
    drop(held);
    drop(apps);
}

fn children_of(parent: u32) -> Vec<(u32, String)> {
    let snapshot = unsafe { OwnedHandle::from_raw_handle(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)) };
    let mut entry = PROCESSENTRY32W {
        dwSize: u32::try_from(size_of::<PROCESSENTRY32W>()).expect("the size of an entry"),
        ..Default::default()
    };
    let mut found = Vec::new();
    let mut more = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) } != 0;
    while more {
        if entry.th32ParentProcessID == parent {
            let name = String::from_utf16_lossy(&entry.szExeFile);
            found.push((entry.th32ProcessID, name.split('\0').next().unwrap_or_default().to_owned()));
        }
        more = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } != 0;
    }
    found
}

fn child_of(parent: u32, program: &str) -> Option<u32> {
    children_of(parent).into_iter().find_map(|(pid, name)| (name == program).then_some(pid))
}

fn browser_of(app: u32) -> u32 {
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        if let Some(browser) = child_of(app, "msedgewebview2.exe") {
            return browser;
        }
        assert!(Instant::now() < deadline, "the app {app} started no browser");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn profile_lock() -> PathBuf {
    PathBuf::from(std::env::var_os("LOCALAPPDATA").expect("the local data folder")).join("dev.ownmcp.desktop/EBWebView/lockfile")
}

fn start_whose_browser_holds_the_profile_and_hangs(limit: Duration) -> (Child, Suspended) {
    wait_until("the end of the browsers before", || !profile_lock().exists());
    let app = start_with_a_window_within(limit, &["--background"]);
    let deadline = Instant::now() + limit;
    while !profile_lock().exists() {
        assert!(Instant::now() < deadline, "the browser takes no profile");
    }
    let browser = Suspended::process(browser_of(app.id()));
    (app, browser)
}

fn engines() -> String {
    powershell("@(Get-Process ownmcp-engine -ErrorAction SilentlyContinue).Count")
}

fn new_start_after_its_browser_ends(limit: Duration, wait: Duration) -> Option<Duration> {
    let began = Instant::now();
    let mut app = start_with_a_window_within(limit, &["--background"]);
    let browser = browser_of(app.id());
    std::thread::sleep(wait);
    Suspended::process(browser).end();
    let deadline = Instant::now() + limit * 2;
    loop {
        assert!(Instant::now() < deadline, "the start waits without a browser past its limit of {limit:?}");
        if let Some(status) = app.try_wait().expect("the start can be awaited") {
            assert_eq!(status.code(), Some(0), "the start ended without a new one");
            return Some(began.elapsed());
        }
        if has_an_engine(app.id()) {
            app.kill().expect("the app ends");
            app.wait().expect("the app can be awaited");
            wait_until("the end of the engine", || engines() == "0");
            return None;
        }
    }
}

fn starts_again_with_its_arguments(limit: Duration, is_wanted: impl Fn(Duration) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(300);
    let mut waits = (100..400).step_by(25).map(Duration::from_millis).cycle();
    while !waits
        .next()
        .and_then(|wait| new_start_after_its_browser_ends(limit, wait))
        .is_some_and(&is_wanted)
    {
        assert!(Instant::now() < deadline, "no start ended this way after its browser");
        drop(Apps);
    }
    wait_until("the engine of the new start", || engines() == "1");
    std::thread::sleep(limit + Duration::from_secs(5));
    assert_eq!((engines(), Apps::arguments()), ("1".to_owned(), vec!["--background".to_owned()]));
}

#[test]
fn a_start_whose_browser_ends_before_the_window_opens_starts_again_with_its_arguments() {
    let _one = one_app();
    let apps = Apps;
    let limit = Duration::from_secs(15);
    starts_again_with_its_arguments(limit, |ended_after| ended_after >= limit);
    drop(apps);
}

#[test]
fn a_start_in_the_background_whose_web_view_fails_starts_again_with_its_arguments() {
    let _one = one_app();
    let apps = Apps;
    let limit = Duration::from_secs(15);
    starts_again_with_its_arguments(limit, |ended_after| ended_after < limit);
    drop(apps);
}

fn a_hung_browser_stops_the_start(limit: Duration) -> bool {
    let mut earlier = start(&["--background"]);
    wait_for_the_engine_of(&mut earlier);
    let browser = Suspended::process(browser_of(earlier.id()));
    earlier.kill().expect("the earlier app ends");
    earlier.wait().expect("the earlier app can be awaited");
    wait_until("the end of the earlier engine", || engines() == "0");

    let code = |arguments: &[&str]| {
        let mut app = start_with_a_window_within(limit, arguments);
        let deadline = Instant::now() + limit * 4;
        loop {
            let status = app.try_wait().expect("the start can be awaited");
            if status.is_some() || browser.has_ended() || Instant::now() > deadline {
                return status.and_then(|status| status.code());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    let ended = code(&["--background"]);
    wait_until("the end of the start in the background beside the hung browser", || {
        browser.has_ended() || Apps::arguments().is_empty()
    });
    let tells = !message_box().is_null();
    if browser.has_ended() {
        return false;
    }
    assert_eq!((ended, tells), (Some(0), false));

    let ended = code(&["ownmcp://settings"]);
    wait_until("the message box beside the hung browser", || browser.has_ended() || !message_box().is_null());
    std::thread::sleep(limit * 2);
    let left = (engines(), Apps::arguments());
    if browser.has_ended() {
        return false;
    }
    assert_eq!((ended, left), (Some(0), ("0".to_owned(), vec!["--tell".to_owned()])));
    true
}

#[test]
fn a_browser_that_never_answers_stops_the_start_after_one_new_try_and_the_next_start_opens() {
    let _one = one_app();
    let apps = Apps;
    let stops = (0..3).any(|_| {
        let stops = a_hung_browser_stops_the_start(Duration::from_secs(8));
        if !stops {
            drop(Apps);
        }
        stops
    });
    assert!(stops, "the hung browser ended by itself three times");

    let mut next = start(&["--background"]);
    wait_for_the_engine_of(&mut next);
    next.kill().expect("the next app ends");
    next.wait().expect("the next app can be awaited");
    drop(apps);
}

#[test]
fn a_click_beside_the_message_of_a_failed_start_opens_the_only_app() {
    let _one = one_app();
    let apps = Apps;
    let without_a_browser = tempfile::tempdir().expect("a folder");
    let failed = Command::new(SHELL)
        .env("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", without_a_browser.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .status()
        .expect("the app starts");
    assert_eq!(failed.code(), Some(0), "the start without a browser made no new try");
    wait_until("the message box", || !message_box().is_null());

    let told = powershell(&format!(
        "Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes; [Windows.Automation.AutomationElement]::FromHandle([IntPtr]{}).FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition) | ForEach-Object {{ $_.Current.Name }}",
        message_box() as usize
    ));
    assert!(
        told.contains("open OwnMCP again") && !told.contains("does not respond"),
        "the message box says {told:?}"
    );

    let mut clicked = start(&["ownmcp://settings"]);
    wait_for_the_engine_of(&mut clicked);
    assert_eq!(start(&["ownmcp://settings"]).wait().expect("the start can be awaited").code(), Some(0));
    let mut running = Apps::arguments();
    running.sort();
    assert_eq!(
        (running, engines()),
        (vec!["--tell".to_owned(), "ownmcp://settings".to_owned()], "1".to_owned())
    );
    assert!(!message_box().is_null(), "the message box closed by itself");
    drop(apps);
}

#[test]
fn a_slow_start_whose_window_opens_within_the_limit_runs_on() {
    let _one = one_app();
    let apps = Apps;
    let limit = Duration::from_secs(20);
    let began = Instant::now();
    let mut slow = start_with_a_window_within(limit, &["--background"]);
    let browser = Suspended::process(browser_of(slow.id()));
    std::thread::sleep(Duration::from_secs(8));
    assert!(!has_an_engine(slow.id()), "the window opened without its browser");
    drop(browser);
    wait_for_the_engine_of(&mut slow);
    std::thread::sleep((limit + Duration::from_secs(5)).saturating_sub(began.elapsed()));
    assert_eq!(slow.try_wait().expect("the start can be awaited"), None);
    assert_eq!((engines(), Apps::arguments()), ("1".to_owned(), vec!["--background".to_owned()]));
    drop(apps);
}

const OTHER_PROFILE: &str = "OWNMCP_TEST_OTHER_PROFILE";

struct OtherProgram {
    program: Child,
    _folder: tempfile::TempDir,
}

impl OtherProgram {
    fn open() -> Self {
        let folder = tempfile::tempdir().expect("a folder");
        let copy = folder.path().join("other-program.exe");
        std::fs::copy(std::env::current_exe().expect("the test program"), &copy).expect("a copy of the test program");
        let program = Command::new(copy)
            .args(["--exact", "another_program_with_a_web_view", "--ignored"])
            .env(OTHER_PROFILE, folder.path())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .expect("the other program starts");
        wait_until("the web view of the other program", || folder.path().join("opened").exists());
        Self { program, _folder: folder }
    }

    fn browsers(&self) -> Vec<(u32, String)> {
        let browser = browser_of(self.program.id());
        let mut browsers = children_of(browser);
        browsers.push((browser, "msedgewebview2.exe".to_owned()));
        browsers
    }
}

impl Drop for OtherProgram {
    fn drop(&mut self) {
        let _ = self.program.kill();
        let _ = self.program.wait();
    }
}

#[test]
#[ignore = "another test runs it as the program of somebody else"]
fn another_program_with_a_web_view() {
    let folder = PathBuf::from(std::env::var_os(OTHER_PROFILE).expect("a folder"));
    let profile = HSTRING::from(folder.join("profile").as_os_str());
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.ok().expect("COM");
    let (created, environment) = channel();
    CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| {
            unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &profile, None, &handler) }.map_err(webview2_com::Error::WindowsError)
        }),
        Box::new(move |result, environment| {
            result?;
            created.send(environment).map_err(|_| E_UNEXPECTED.into())
        }),
    )
    .expect("an answer");
    let environment = environment.recv().ok().flatten().expect("an environment");
    let (created, controller) = channel();
    CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe { environment.CreateCoreWebView2Controller(HWND_MESSAGE, &handler) }.map_err(webview2_com::Error::WindowsError)),
        Box::new(move |result, controller| {
            result?;
            created.send(controller).map_err(|_| E_UNEXPECTED.into())
        }),
    )
    .expect("an answer");
    let _controller = controller.recv().ok().flatten().expect("a web view");
    std::fs::write(folder.join("opened"), "").expect("the mark");
    let mut message = MSG::default();
    while unsafe { GetMessageW(&mut message, None, 0, 0) }.as_bool() {
        unsafe { DispatchMessageW(&message) };
    }
}

#[test]
fn a_second_click_on_a_start_that_hangs_ends_at_once_and_its_link_opens_after_the_browser_of_that_start_ended() {
    let _one = one_app();
    let apps = Apps;
    let (mut hanging, browser) = start_whose_browser_holds_the_profile_and_hangs(Duration::from_secs(25));
    let mut other = OtherProgram::open();
    let browsers = other.browsers();
    let clicked = Instant::now();
    assert_eq!(start(&["ownmcp://settings"]).wait().expect("the click can be awaited").code(), Some(0));
    assert!(clicked.elapsed() < Duration::from_secs(5), "the click waited {:?}", clicked.elapsed());
    assert_eq!(
        (hanging.try_wait().expect("the start can be awaited"), Apps::arguments()),
        (None, vec!["--background".to_owned()])
    );

    assert_eq!(hanging.wait().expect("the start can be awaited").code(), Some(0));
    assert!(browser.has_ended(), "the browser of the start that hung still runs");
    wait_until("the engine of the new start", || engines() == "1");
    assert_eq!(Apps::arguments(), ["ownmcp://settings"]);
    assert_eq!(other.program.try_wait().expect("the other program can be awaited"), None);
    let left = other.browsers();
    assert!(
        browsers.iter().all(|browser| left.contains(browser)),
        "of the browsers {browsers:?} of another program {left:?} run"
    );
    drop(browser);
    drop(apps);
}

fn suspended_while_it_ends(app: &Child) -> Option<Suspended> {
    let deadline = Instant::now() + Duration::from_secs(90);
    while child_of(app.id(), "ownmcp.exe").is_none() {
        assert!(Instant::now() < deadline, "the app starts no new one");
    }
    let process = unsafe { OpenProcess(PROCESS_SUSPEND_RESUME, 0, app.id()) };
    if process.is_null() {
        return None;
    }
    let ending = Suspended(unsafe { OwnedHandle::from_raw_handle(process) });
    (unsafe { NtSuspendProcess(ending.0.as_raw_handle()) } == 0).then_some(ending)
}

fn an_engine_starts_within(limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if engines() == "1" {
            return true;
        }
    }
    false
}

#[test]
fn a_new_start_opens_while_the_app_before_it_is_still_ending() {
    let _one = one_app();
    let deadline = Instant::now() + Duration::from_secs(150);
    let mut opened = false;
    while !opened {
        assert!(Instant::now() < deadline, "no new start opened beside an app that was still ending");
        let apps = Apps;
        let (mut hanging, browser) = start_whose_browser_holds_the_profile_and_hangs(Duration::from_secs(10));
        if let Some(ending) = suspended_while_it_ends(&hanging) {
            opened = an_engine_starts_within(Duration::from_secs(15)) && hanging.try_wait().expect("the start can be awaited").is_none();
            drop(ending);
        }
        assert_eq!(hanging.wait().expect("the start can be awaited").code(), Some(0));
        drop(browser);
        drop(apps);
    }
}
