use std::path::PathBuf;

pub struct Folders {
    pub engine: PathBuf,
    pub local: PathBuf,
}

fn bundle(folders: &Folders) -> Option<PathBuf> {
    let file = folders.engine.join("claude").join("OwnMCP.mcpb");
    std::fs::symlink_metadata(&file).is_ok_and(|found| found.is_file()).then_some(file)
}

pub fn open(folders: &Folders) -> bool {
    bundle(folders).is_some_and(|file| system::open(&folders.local, &file))
}

pub fn show(folders: &Folders) -> bool {
    bundle(folders).is_some_and(|file| system::show(&folders.local, &file))
}

#[cfg(target_os = "macos")]
mod system {
    use std::path::Path;
    use std::process::{Command, Stdio};

    const CLAUDE: &str = "com.anthropic.claudefordesktop";

    fn ran(options: &[&str], file: &Path) -> bool {
        Command::new("/usr/bin/open")
            .args(options)
            .arg(file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }

    pub fn open(_: &Path, file: &Path) -> bool {
        ran(&["-b", CLAUDE], file)
    }

    pub fn show(_: &Path, file: &Path) -> bool {
        ran(&["-R"], file)
    }
}

#[cfg(windows)]
mod system {
    use std::ffi::{OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Path, PathBuf};
    use windows_sys::Win32::Foundation::{CloseHandle, MAX_PATH};
    use windows_sys::Win32::System::SystemInformation::GetWindowsDirectoryW;
    use windows_sys::Win32::System::Threading::{CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW};
    use windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;

    const PLACES: [&str; 2] = [r"AnthropicClaude\claude.exe", r"Microsoft\WindowsApps\Claude_pzs8sxrjxfjjc\claude-desktop.exe"];

    fn wide(text: &OsStr) -> Vec<u16> {
        text.encode_wide().chain([0]).collect()
    }

    fn quoted(path: &Path) -> OsString {
        let mut text = OsString::from("\"");
        text.push(path);
        text.push("\"");
        text
    }

    fn started(program: &Path, option: &str, file: &Path, folder: &Path) -> bool {
        let mut line = quoted(program);
        line.push(" ");
        line.push(option);
        line.push(quoted(file));
        let (program, mut line, folder) = (wide(program.as_os_str()), wide(&line), wide(folder.as_os_str()));
        let startup = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            ..Default::default()
        };
        let mut process = PROCESS_INFORMATION::default();
        let none = std::ptr::null();
        if unsafe {
            CreateProcessW(
                program.as_ptr(),
                line.as_mut_ptr(),
                none,
                none,
                0,
                0,
                none.cast(),
                folder.as_ptr(),
                &startup,
                &mut process,
            )
        } == 0
        {
            return false;
        }
        unsafe {
            AllowSetForegroundWindow(process.dwProcessId);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
        }
        true
    }

    fn windows() -> Option<PathBuf> {
        let mut buffer = [0u16; MAX_PATH as usize];
        let length = unsafe { GetWindowsDirectoryW(buffer.as_mut_ptr(), MAX_PATH) } as usize;
        (length > 0 && length < buffer.len()).then(|| PathBuf::from(OsString::from_wide(&buffer[..length])))
    }

    pub fn open(local: &Path, file: &Path) -> bool {
        PLACES.iter().any(|place| started(&local.join(place), "", file, local))
    }

    pub fn show(local: &Path, file: &Path) -> bool {
        windows().is_some_and(|windows| started(&windows.join("explorer.exe"), "/select,", file, local))
    }
}

#[cfg(target_os = "linux")]
mod system {
    use std::path::Path;

    pub fn open(_: &Path, _: &Path) -> bool {
        false
    }

    pub fn show(_: &Path, _: &Path) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::{Folders, bundle, open, show};

    fn folders(root: &std::path::Path) -> Folders {
        Folders {
            engine: root.join("engine"),
            local: root.join("local"),
        }
    }

    #[test]
    fn only_the_file_that_the_engine_wrote_is_handed_on() {
        let root = tempfile::tempdir().expect("a folder");
        let folders = folders(root.path());
        let file = folders.engine.join("claude").join("OwnMCP.mcpb");
        assert_eq!((bundle(&folders), open(&folders), show(&folders)), (None, false, false));
        std::fs::create_dir_all(&file).expect("a folder in its place");
        assert_eq!(bundle(&folders), None);
        std::fs::remove_dir(&file).expect("the folder is gone");
        std::fs::write(&file, "bundle").expect("the file");
        assert_eq!(bundle(&folders), Some(file));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_its_place_is_not_handed_on() {
        let root = tempfile::tempdir().expect("a folder");
        let folders = folders(root.path());
        let elsewhere = root.path().join("elsewhere.mcpb");
        std::fs::write(&elsewhere, "bundle").expect("a file");
        std::fs::create_dir_all(folders.engine.join("claude")).expect("the folder of the engine");
        std::os::unix::fs::symlink(&elsewhere, folders.engine.join("claude").join("OwnMCP.mcpb")).expect("a link");
        assert_eq!(bundle(&folders), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_device_without_claude_in_its_two_places_starts_nothing() {
        let root = tempfile::tempdir().expect("a folder");
        let folders = folders(root.path());
        std::fs::create_dir_all(folders.engine.join("claude")).expect("the folder of the engine");
        std::fs::create_dir_all(&folders.local).expect("the local folder");
        std::fs::write(folders.engine.join("claude").join("OwnMCP.mcpb"), "bundle").expect("the file");
        assert!(!open(&folders));
    }
}
