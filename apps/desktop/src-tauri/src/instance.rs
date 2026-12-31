use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};
use windows_sys::Win32::UI::WindowsAndMessaging::FindWindowW;
use windows_sys::w;

const ENDS_WITHIN: Duration = Duration::from_secs(10);
const PAUSE: Duration = Duration::from_millis(50);

fn has_a_mutex() -> bool {
    let mutex = unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, w!("dev.ownmcp.desktop-sim")) };
    !mutex.is_null() && unsafe { CloseHandle(mutex) } != 0
}

fn has_a_window() -> bool {
    !unsafe { FindWindowW(w!("dev.ownmcp.desktop-sic"), w!("dev.ownmcp.desktop-siw")) }.is_null()
}

pub fn runs_or_has_ended() -> bool {
    let deadline = Instant::now() + ENDS_WITHIN;
    while has_a_mutex() && !has_a_window() {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(PAUSE);
    }
    true
}
