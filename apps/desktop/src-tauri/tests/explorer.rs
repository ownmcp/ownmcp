#![cfg(windows)]

use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject};
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SUSPEND_RESUME};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetShellWindow, GetWindowThreadProcessId};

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

struct SuspendedExplorer(OwnedHandle);

impl SuspendedExplorer {
    fn new() -> Self {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(GetShellWindow(), &mut pid) };
        let process = unsafe { OpenProcess(PROCESS_SUSPEND_RESUME, 0, pid) };
        assert!(!process.is_null(), "Explorer cannot be opened");
        let explorer = Self(unsafe { OwnedHandle::from_raw_handle(process) });
        assert_eq!(unsafe { NtSuspendProcess(explorer.0.as_raw_handle()) }, 0, "Explorer cannot be suspended");
        explorer
    }
}

impl Drop for SuspendedExplorer {
    fn drop(&mut self) {
        unsafe { NtResumeProcess(self.0.as_raw_handle()) };
    }
}

fn start() -> Child {
    Command::new(SHELL)
        .args(["--background", "--through-explorer"])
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
    let mut started = start();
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
        (Some(true), vec!["--background".to_owned()])
    );
    drop(apps);
}

#[test]
fn the_app_that_an_assistant_starts_runs_by_itself_and_alone_when_explorer_does_not_answer() {
    let _one = one_app();
    let apps = Apps;
    let explorer = SuspendedExplorer::new();
    let mut started = start();
    let deadline = Instant::now() + Duration::from_secs(90);
    let mut engine = false;
    while !engine && Instant::now() < deadline && started.try_wait().expect("the app can be awaited").is_none() {
        engine = has_an_engine(started.id());
    }
    drop(explorer);
    std::thread::sleep(Duration::from_secs(5));
    assert_eq!((engine, Apps::arguments()), (true, vec!["--background --through-explorer".to_owned()]));
    drop(apps);
}
