#![cfg(windows)]

use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject};
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SUSPEND_RESUME};
use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, GetShellWindow, GetWindowThreadProcessId, PostMessageW, WM_CLOSE};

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
            "Get-CimInstance Win32_Process | Where-Object ExecutablePath -eq $env:OWNMCP_TEST_SHELL | ForEach-Object { taskkill.exe /F /T /PID $_.ProcessId } | Out-Null; exit 0",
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
        let process = unsafe { OpenProcess(PROCESS_SUSPEND_RESUME, 0, pid) };
        assert!(!process.is_null(), "process {pid} cannot be opened");
        let suspended = Self(unsafe { OwnedHandle::from_raw_handle(process) });
        assert_eq!(unsafe { NtSuspendProcess(suspended.0.as_raw_handle()) }, 0, "process {pid} cannot be suspended");
        suspended
    }
}

impl Drop for Suspended {
    fn drop(&mut self) {
        unsafe { NtResumeProcess(self.0.as_raw_handle()) };
    }
}

fn start(arguments: &[&str]) -> Child {
    Command::new(SHELL)
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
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

fn wait_until(what: &str, holds: impl Fn() -> bool) {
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
    let first = start(&["--background"]);
    wait_until("the engine of the first app", || has_an_engine(first.id()));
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
    assert_eq!(running, ["--background", "--tell-no-answer"]);
    assert_eq!(powershell("@(Get-Process ownmcp-engine -ErrorAction SilentlyContinue).Count"), "1");

    assert_ne!(unsafe { PostMessageW(message_box(), WM_CLOSE, 0, 0) }, 0, "the message box cannot be closed");
    wait_until("the end of the message box", || Apps::arguments() == ["--background"]);
    drop(hanging);
    drop(apps);
}
