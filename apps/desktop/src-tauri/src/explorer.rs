use crate::{BACKGROUND, BY_ASSISTANT};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::mpsc::channel;
use std::time::Duration;
use windows::Win32::System::Com::{CLSCTX_LOCAL_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, IDispatch, IServiceProvider};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Shell::{
    IShellBrowser, IShellDispatch2, IShellFolderViewDual, IShellWindows, SID_STopLevelBrowser, SVGIO_BACKGROUND, SWC_DESKTOP, SWFO_NEEDDISPATCH, ShellWindows,
};
use windows::core::{BSTR, Interface, Result};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetShellWindow, GetWindowThreadProcessId};

const THROUGH_EXPLORER: &str = "--through-explorer";
const ANSWER_WITHIN: Duration = Duration::from_secs(3);

fn runs_for_the_current_user() -> bool {
    let window = unsafe { GetShellWindow() };
    if window.is_null() {
        return false;
    }
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, &mut pid) };
    crate::pipe::user_with(pid).is_some_and(|user| crate::pipe::current_user() == Some(user))
}

fn ask(program: &Path) -> Result<()> {
    let program = BSTR::from_wide(&program.as_os_str().encode_wide().collect::<Vec<_>>());
    let absent = VARIANT::default();
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let windows: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_LOCAL_SERVER)?;
        let desktop = windows.FindWindowSW(&VARIANT::from(0), &absent, SWC_DESKTOP, &mut 0, SWFO_NEEDDISPATCH)?;
        let browser: IShellBrowser = desktop.cast::<IServiceProvider>()?.QueryService(&SID_STopLevelBrowser)?;
        let background: IDispatch = browser.QueryActiveShellView()?.GetItemObject(SVGIO_BACKGROUND)?;
        let shell: IShellDispatch2 = background.cast::<IShellFolderViewDual>()?.Application()?.cast()?;
        shell.ShellExecute(
            &program,
            &VARIANT::from(format!("{BACKGROUND} {BY_ASSISTANT}").as_str()),
            &absent,
            &absent,
            &absent,
        )
    }
}

pub fn starts_the_app() -> bool {
    if !std::env::args().any(|argument| argument == THROUGH_EXPLORER) || !runs_for_the_current_user() {
        return false;
    }
    let Ok(program) = std::env::current_exe() else {
        return false;
    };
    let (answer, answered) = channel();
    std::thread::spawn(move || answer.send(ask(&program).is_ok()));
    answered.recv_timeout(ANSWER_WITHIN).unwrap_or(false)
}
