use ownmcp_control::generated::FolderOpenResultResult as Outcome;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const WITHIN: Duration = Duration::from_secs(10);

type Opener = dyn Fn(&Path, Instant) -> bool + Send + Sync;

type Tried = Arc<Mutex<HashSet<PathBuf>>>;

struct Attempt {
    tried: Tried,
    folder: PathBuf,
    result: Outcome,
    outcome: Option<oneshot::Sender<Outcome>>,
}

impl Attempt {
    fn begin(tried: &Tried, folder: PathBuf, outcome: oneshot::Sender<Outcome>) -> Option<Attempt> {
        let free = tried.lock().unwrap_or_else(PoisonError::into_inner).insert(folder.clone());
        free.then(|| Attempt {
            tried: tried.clone(),
            folder,
            result: Outcome::Failed,
            outcome: Some(outcome),
        })
    }

    fn run(&mut self, until: Instant, open: &Opener) {
        let read = |folder: &Path| std::fs::read_dir(folder).is_ok();
        self.result = show(&self.folder, until, read, |folder| open(folder, until));
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        self.tried.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.folder);
        if let Some(outcome) = self.outcome.take() {
            let _ = outcome.send(self.result);
        }
    }
}

pub struct Folders {
    open: Arc<Opener>,
    within: Duration,
    tried: Tried,
}

impl Default for Folders {
    fn default() -> Folders {
        Folders::through(WITHIN, system::open)
    }
}

impl Folders {
    fn through(within: Duration, open: impl Fn(&Path, Instant) -> bool + Send + Sync + 'static) -> Folders {
        Folders {
            open: Arc::new(open),
            within,
            tried: Tried::default(),
        }
    }

    pub fn open(&self, folder: PathBuf, answer: impl FnOnce(Outcome) + Send + 'static) {
        let (outcome, shown) = oneshot::channel();
        let (open, within) = (self.open.clone(), self.within);
        let until = Instant::now() + within;
        if let Some(mut attempt) = Attempt::begin(&self.tried, folder, outcome) {
            let _ = std::thread::Builder::new().spawn(move || attempt.run(until, open.as_ref()));
        }
        tauri::async_runtime::spawn(async move {
            let shown = tokio::time::timeout(within, shown).await;
            answer(shown.ok().and_then(Result::ok).unwrap_or(Outcome::Failed));
        });
    }
}

fn show(folder: &Path, until: Instant, read: impl FnOnce(&Path) -> bool, open: impl FnOnce(&Path) -> bool) -> Outcome {
    if !folder.is_absolute() {
        return Outcome::Failed;
    }
    match std::fs::metadata(folder) {
        Ok(found) if !found.is_dir() => Outcome::Failed,
        Ok(_) if read(folder) => {
            if Instant::now() < until && open(folder) {
                Outcome::Opened
            } else {
                Outcome::Failed
            }
        }
        _ => Outcome::Unreachable,
    }
}

#[cfg(target_os = "linux")]
pub mod system {
    use gtk::gio::prelude::*;
    use gtk::gio::{AppInfo, AppLaunchContext};
    use std::ffi::OsString;
    use std::path::Path;
    use std::sync::OnceLock;
    use std::time::Instant;
    use tauri::Url;
    use zbus::blocking::Connection;
    use zbus::blocking::connection::Builder;

    pub const SERVICE: &str = "org.freedesktop.FileManager1";
    pub const OBJECT: &str = "/org/freedesktop/FileManager1";

    static USERS: OnceLock<Vec<(&'static str, Option<OsString>)>> = OnceLock::new();

    pub fn keep_for_others(names: &[&'static str]) {
        USERS.get_or_init(|| names.iter().map(|name| (*name, std::env::var_os(name))).collect());
    }

    pub fn give_back() {
        for (name, value) in USERS.get().into_iter().flatten() {
            match value {
                Some(value) => unsafe { std::env::set_var(name, value) },
                None => unsafe { std::env::remove_var(name) },
            }
        }
    }

    pub fn open(folder: &Path, until: Instant) -> bool {
        Builder::session().is_ok_and(|bus| open_over(bus, folder, until))
    }

    pub fn open_over(bus: Builder, folder: &Path, until: Instant) -> bool {
        let left = until.saturating_duration_since(Instant::now());
        bus.method_timeout(left)
            .build()
            .is_ok_and(|bus| Instant::now() < until && show(&bus, folder).is_ok())
    }

    pub fn start(address: &str, _: Instant) -> bool {
        let address = if Path::new(address).is_absolute() {
            Url::from_file_path(address).ok()
        } else {
            Url::parse(address).ok()
        };
        address.is_some_and(|address| AppInfo::launch_default_for_uri(address.as_str(), Some(&as_the_user_started())).is_ok())
    }

    fn as_the_user_started() -> AppLaunchContext {
        let context = AppLaunchContext::new();
        for (name, value) in USERS.get().into_iter().flatten() {
            match value {
                Some(value) => context.setenv(name, value),
                None => context.unsetenv(name),
            }
        }
        context
    }

    fn show(bus: &Connection, folder: &Path) -> zbus::Result<()> {
        let address = Url::from_file_path(folder).map_err(|()| zbus::Error::Unsupported)?;
        bus.call_method(Some(SERVICE), OBJECT, Some(SERVICE), "ShowFolders", &([address.as_str()].as_slice(), ""))?;
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub mod system {
    use objc2_foundation::{NSNumber, NSString, NSURL, NSURLIsPackageKey};
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const FINDER: &str = "com.apple.finder";

    pub fn is_package(folder: &Path) -> bool {
        let Some(name) = folder.to_str() else {
            return true;
        };
        let address = NSURL::fileURLWithPath(&NSString::from_str(name));
        let mut value = None;
        let read = unsafe { address.getResourceValue_forKey_error(&mut value, NSURLIsPackageKey) };
        let package = value.and_then(|value| value.downcast::<NSNumber>().ok());
        read.is_err() || package.is_none_or(|package| package.as_bool())
    }

    pub fn open(folder: &Path, until: Instant) -> bool {
        let Ok(folder) = std::fs::canonicalize(folder) else {
            return false;
        };
        !is_package(&folder) && ran(Command::new("/usr/bin/open").args(["-b", FINDER]).arg(folder), until)
    }

    pub fn start(address: &str, until: Instant) -> bool {
        ran(Command::new("/usr/bin/open").arg(address), until)
    }

    pub fn ran(command: &mut Command, until: Instant) -> bool {
        if Instant::now() >= until {
            return false;
        }
        let Ok(mut child) = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else {
            return false;
        };
        while Instant::now() < until {
            match child.try_wait() {
                Ok(Some(status)) => return status.success(),
                Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                Err(_) => break,
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        false
    }
}

#[cfg(windows)]
pub mod system {
    use std::path::{Path, PathBuf};
    use std::time::Instant;
    use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize};
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        SEE_MASK_CLASSNAME, SEE_MASK_FLAG_NO_UI, SEE_MASK_IDLIST, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, SHParseDisplayName, ShellExecuteExW,
    };
    use windows::core::{HSTRING, PCWSTR, Result, w};
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    struct Apartment;

    impl Apartment {
        fn enter() -> Result<Apartment> {
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
            Ok(Apartment)
        }
    }

    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    pub struct Item(pub *mut ITEMIDLIST);

    impl Drop for Item {
        fn drop(&mut self) {
            unsafe { CoTaskMemFree(Some(self.0.cast())) };
        }
    }

    pub fn item(folder: &Path) -> Result<Item> {
        let name = HSTRING::from(folder.components().collect::<PathBuf>().as_path());
        let mut item = Item(std::ptr::null_mut());
        unsafe { SHParseDisplayName(&name, None, &mut item.0, 0, None)? };
        Ok(item)
    }

    pub fn open(folder: &Path, until: Instant) -> bool {
        show(folder, until).unwrap_or(false)
    }

    pub fn start(address: &str, until: Instant) -> bool {
        begin(&HSTRING::from(address), until).unwrap_or(false)
    }

    fn begin(address: &HSTRING, until: Instant) -> Result<bool> {
        let _apartment = Apartment::enter()?;
        if Instant::now() >= until {
            return Ok(false);
        }
        let mut asked = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpVerb: w!("open"),
            lpFile: PCWSTR(address.as_ptr()),
            nShow: SW_SHOWNORMAL,
            ..Default::default()
        };
        unsafe { ShellExecuteExW(&mut asked)? };
        Ok(true)
    }

    fn show(folder: &Path, until: Instant) -> Result<bool> {
        let _apartment = Apartment::enter()?;
        let item = item(folder)?;
        if Instant::now() >= until {
            return Ok(false);
        }
        let mut asked = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI | SEE_MASK_IDLIST | SEE_MASK_CLASSNAME,
            lpVerb: w!("explore"),
            lpClass: w!("folder"),
            lpIDList: item.0.cast(),
            nShow: SW_SHOWNORMAL,
            ..Default::default()
        };
        unsafe { ShellExecuteExW(&mut asked)? };
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::{Folders, Outcome, show, system};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
    use std::sync::{Arc, Mutex, PoisonError};
    use std::time::{Duration, Instant};

    const SOON: Duration = Duration::from_secs(20);

    fn names() -> Vec<&'static str> {
        let mut names = vec![
            "-n",
            "Files, 100% new",
            "a%20b",
            "%TEMP%",
            "a&calc",
            "it's;$(id)`id`",
            "Übergrößen 資料 👩🏽‍💻",
            "a#b",
        ];
        if cfg!(unix) {
            names.extend(["a\"b", "a?b", "a\\b", "a\nb"]);
        }
        names
    }

    fn made(name: &str) -> (tempfile::TempDir, PathBuf) {
        let root = tempfile::tempdir().expect("a folder");
        let folder = root.path().canonicalize().expect("the folder has a path").join(name);
        std::fs::create_dir(&folder).unwrap_or_else(|error| panic!("the folder {name}: {error}"));
        (root, folder)
    }

    fn pressed(folders: &Folders, folder: &Path) -> Receiver<Outcome> {
        let (sender, outcome) = channel();
        folders.open(folder.to_owned(), move |answer| {
            let _ = sender.send(answer);
        });
        outcome
    }

    fn outcome(folders: &Folders, folder: &Path) -> Outcome {
        pressed(folders, folder).recv_timeout(SOON).expect("an answer")
    }

    #[test]
    fn only_an_existing_folder_is_handed_on_and_the_answer_says_what_the_system_did() {
        let (root, folder) = made("Files");
        let file = folder.join("report.pdf");
        std::fs::write(&file, "report").expect("a file");
        let handed = Arc::new(Mutex::new(Vec::new()));
        let through = |opens: bool| {
            let handed = handed.clone();
            Folders::through(SOON, move |folder, _| {
                handed.lock().unwrap_or_else(PoisonError::into_inner).push(folder.to_owned());
                opens
            })
        };
        let opens = through(true);
        for (path, expected) in [
            (file.clone(), Outcome::Failed),
            (PathBuf::from("."), Outcome::Failed),
            (file.join("below"), Outcome::Unreachable),
            (root.path().join("gone"), Outcome::Unreachable),
        ] {
            assert_eq!(outcome(&opens, &path), expected, "{}", path.display());
        }
        assert!(handed.lock().unwrap_or_else(PoisonError::into_inner).is_empty());
        assert_eq!(
            (outcome(&opens, &folder), outcome(&through(false), &folder)),
            (Outcome::Opened, Outcome::Failed)
        );
        assert_eq!(*handed.lock().unwrap_or_else(PoisonError::into_inner), [folder.clone(), folder]);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_read_is_unreachable() {
        use std::os::unix::fs::PermissionsExt;
        let (_root, folder) = made("Files");
        let closed = |mode| std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(mode)).expect("the mode of the folder");
        closed(0o000);
        let answer = outcome(&Folders::through(SOON, |_, _| true), &folder);
        closed(0o700);
        assert_eq!(answer, Outcome::Unreachable);
    }

    #[test]
    fn a_folder_opens_while_the_file_manager_hangs_on_another_one_that_fails_at_its_limit() {
        const LIMIT: Duration = Duration::from_secs(2);
        let ((_slow, slow), (_quick, quick)) = (made("Slow"), made("Quick"));
        let (entered, enters) = channel();
        let (release, released) = channel::<()>();
        let (hangs, released) = (slow.clone(), Mutex::new(released));
        let folders = Folders::through(LIMIT, move |folder, _| {
            if folder == hangs {
                let _ = entered.send(());
                let _ = released.lock().unwrap_or_else(PoisonError::into_inner).recv_timeout(SOON);
            }
            true
        });
        let started = Instant::now();
        let first = pressed(&folders, &slow);
        enters.recv_timeout(SOON).expect("the file manager gets the first folder");
        assert_eq!(outcome(&folders, &quick), Outcome::Opened);
        assert_eq!(first.recv_timeout(SOON), Ok(Outcome::Failed));
        assert!((LIMIT..SOON / 2).contains(&started.elapsed()));
        drop(release);
    }

    #[test]
    fn a_folder_has_one_attempt_at_a_time_and_is_free_again_when_it_ends() {
        let (_root, folder) = made("Files");
        let (entered, enters) = channel();
        let (release, released) = channel::<()>();
        let (hangs, released) = (AtomicBool::new(true), Mutex::new(released));
        let folders = Folders::through(SOON, move |_, _| {
            let _ = entered.send(());
            if hangs.swap(false, Ordering::Relaxed) {
                let _ = released.lock().unwrap_or_else(PoisonError::into_inner).recv_timeout(SOON);
            }
            true
        });
        let started = Instant::now();
        let first = pressed(&folders, &folder);
        enters.recv_timeout(SOON).expect("the file manager gets the folder");
        assert_eq!([(); 3].map(|()| outcome(&folders, &folder)), [Outcome::Failed; 3]);
        assert!(started.elapsed() < SOON / 2, "a further press waited for the first one");
        assert_eq!(enters.try_iter().count(), 0);
        drop(release);
        assert_eq!(first.recv_timeout(SOON), Ok(Outcome::Opened));
        assert_eq!(outcome(&folders, &folder), Outcome::Opened);
    }

    #[test]
    fn a_folder_is_free_again_after_an_attempt_that_panicked() {
        let (_root, folder) = made("Files");
        let panics = AtomicBool::new(true);
        let folders = Folders::through(SOON, move |_, _| {
            assert!(!panics.swap(false, Ordering::Relaxed), "the opener panics once");
            true
        });
        assert_eq!([(); 2].map(|()| outcome(&folders, &folder)), [Outcome::Failed, Outcome::Opened]);
    }

    #[test]
    fn a_press_whose_time_is_over_never_reaches_the_file_manager() {
        let (_root, folder) = made("Files");
        let (hand, handed) = channel();
        let folders = Folders::through(Duration::ZERO, move |folder, _| hand.send(folder.to_owned()).is_ok());
        assert_eq!(outcome(&folders, &folder), Outcome::Failed);
        drop(folders);
        assert_eq!(handed.recv_timeout(SOON), Err(RecvTimeoutError::Disconnected));
    }

    #[test]
    fn a_folder_that_answers_after_the_limit_never_reaches_the_file_manager() {
        let (_root, folder) = made("Files");
        let until = Instant::now() + Duration::from_secs(1);
        let mut handed = false;
        let answers_late = |_: &Path| {
            std::thread::sleep(until.saturating_duration_since(Instant::now()));
            true
        };
        let answer = show(&folder, until, answers_late, |_| {
            handed = true;
            true
        });
        assert_eq!((answer, handed), (Outcome::Failed, false));
    }

    #[cfg(target_os = "linux")]
    mod linux {
        use super::{SOON, made, names, system};
        use std::os::unix::net::UnixStream;
        use std::sync::{Arc, Mutex, PoisonError};
        use std::time::{Duration, Instant};
        use tauri::Url;
        use zbus::blocking::connection::Builder;

        const HANGS: Duration = Duration::from_secs(3);

        type Asked = (Vec<String>, String);

        #[derive(Clone, Default)]
        struct FileManager {
            asked: Arc<Mutex<Vec<Asked>>>,
            hangs: bool,
        }

        #[zbus::interface(name = "org.freedesktop.FileManager1")]
        impl FileManager {
            fn show_folders(&self, addresses: Vec<String>, startup: String) {
                self.asked.lock().unwrap_or_else(PoisonError::into_inner).push((addresses, startup));
                if self.hangs {
                    std::thread::sleep(HANGS);
                }
            }
        }

        impl FileManager {
            fn opens(&self, folder: &std::path::Path, within: Duration) -> bool {
                let (ours, theirs) = UnixStream::pair().expect("a pair of sockets");
                let served = self.clone();
                let serving = std::thread::spawn(move || {
                    Builder::async_io_unix_stream(theirs)
                        .server(zbus::Guid::generate())
                        .and_then(|builder| builder.p2p().serve_at(system::OBJECT, served))
                        .and_then(Builder::build)
                        .expect("the file manager serves")
                });
                let opened = system::open_over(Builder::async_io_unix_stream(ours).p2p(), folder, Instant::now() + within);
                drop(serving.join().expect("the file manager ends"));
                opened
            }
        }

        #[test]
        fn the_file_manager_gets_the_address_of_exactly_this_folder_whatever_its_name() {
            for name in names() {
                let (_root, folder) = made(name);
                let manager = FileManager::default();
                assert!(manager.opens(&folder, SOON), "{name}");
                let asked = manager.asked.lock().unwrap_or_else(PoisonError::into_inner).clone();
                let [(addresses, startup)] = asked.as_slice() else {
                    panic!("{name}: {asked:?}");
                };
                let folders: Vec<_> = addresses
                    .iter()
                    .map(|address| Url::parse(address).ok().and_then(|address| address.to_file_path().ok()))
                    .collect();
                assert_eq!((folders, startup.as_str()), (vec![Some(folder)], ""), "{name}");
                assert!(addresses[0].bytes().all(|byte| byte.is_ascii_graphic()), "{}", addresses[0]);
            }
        }

        #[test]
        fn a_file_manager_without_an_answer_and_a_missing_one_open_nothing() {
            let (_root, folder) = made("Files");
            let hangs = FileManager {
                hangs: true,
                ..FileManager::default()
            };
            assert!(!hangs.opens(&folder, HANGS / 6));
            let (ours, theirs) = UnixStream::pair().expect("a pair of sockets");
            drop(theirs);
            assert!(!system::open_over(Builder::async_io_unix_stream(ours).p2p(), &folder, Instant::now() + SOON));
        }
    }

    #[cfg(target_os = "macos")]
    mod macos {
        use super::{Folders, Outcome, SOON, made, names, outcome, system};
        use std::process::Command;
        use std::time::{Duration, Instant};

        #[test]
        fn a_folder_that_macos_treats_as_a_program_or_a_package_is_refused_also_behind_a_link() {
            for name in ["Files.app", "FILES.APP", "Files.bundle", "Files.rtfd"] {
                let (root, folder) = made(name);
                assert!(system::is_package(&folder), "{name}");
                let link = root.path().join("Files");
                std::os::unix::fs::symlink(&folder, &link).expect("a link");
                let folders = Folders::default();
                assert_eq!([outcome(&folders, &folder), outcome(&folders, &link)], [Outcome::Failed; 2], "{name}");
            }
        }

        #[test]
        fn a_folder_that_only_looks_unusual_is_no_package() {
            for name in names().into_iter().chain(["Files.app.old", "dev.example.files", "app"]) {
                let (_root, folder) = made(name);
                assert!(!system::is_package(&folder), "{name}");
            }
        }

        #[test]
        fn an_opener_that_hangs_ends_at_its_limit_and_one_that_fails_opens_nothing() {
            let started = Instant::now();
            assert!(!system::ran(Command::new("/bin/sleep").arg("60"), started + Duration::from_millis(500)));
            assert!(started.elapsed() < SOON / 2);
            assert!(!system::ran(&mut Command::new("/usr/bin/false"), Instant::now() + SOON));
            assert!(system::ran(&mut Command::new("/usr/bin/true"), Instant::now() + SOON));
            let (_root, folder) = made("Files");
            let late = folder.join("late");
            assert!(!system::ran(Command::new("/bin/mkdir").arg(&late), Instant::now()));
            assert!(!late.exists());
        }
    }

    #[cfg(windows)]
    mod windows_shell {
        use super::{Folders, Outcome, SOON, made, names, outcome, system};
        use std::path::{Path, PathBuf};
        use std::process::Command;
        use std::time::{Duration, Instant};
        use windows::Win32::UI::Shell::SHGetPathFromIDListW;

        fn shell_path(folder: &Path) -> PathBuf {
            let path = folder.to_str().expect("a path in Unicode");
            PathBuf::from(path.strip_prefix(r"\\?\").unwrap_or(path))
        }

        fn named(item: &system::Item) -> PathBuf {
            let mut name = [0u16; 260];
            assert!(unsafe { SHGetPathFromIDListW(item.0, &mut name) }.as_bool(), "the item has no path");
            let length = name.iter().position(|unit| *unit == 0).unwrap_or(name.len());
            PathBuf::from(String::from_utf16_lossy(&name[..length]))
        }

        #[test]
        fn the_shell_gets_exactly_this_folder_whatever_its_name_and_its_neighbours() {
            for name in names() {
                let (_root, folder) = made(name);
                let folder = shell_path(&folder);
                std::fs::write(folder.with_file_name(format!("{name}.exe")), "").expect("a neighbour");
                let item = system::item(&folder).unwrap_or_else(|error| panic!("{name}: {error}"));
                assert_eq!(named(&item), folder);
            }
        }

        fn powershell(script: &str, folder: &Path) -> String {
            let output = Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", script])
                .env("OWNMCP_TEST_FOLDER", folder)
                .output()
                .expect("PowerShell runs");
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8_lossy(&output.stdout).trim().to_owned()
        }

        #[test]
        fn explorer_shows_the_folder_in_a_window() {
            if std::env::var_os("CI").is_none() {
                return;
            }
            let (_root, folder) = made("Files, 100% new & a");
            let folder = shell_path(&folder);
            assert!(!system::open(&folder, Instant::now()));
            assert_eq!(outcome(&Folders::default(), &folder), Outcome::Opened);
            let deadline = Instant::now() + SOON;
            let script = "$found = @((New-Object -ComObject Shell.Application).Windows() | Where-Object { $_.Document.Folder.Self.Path -eq $env:OWNMCP_TEST_FOLDER }); $found | ForEach-Object { $_.Quit() }; $found.Count";
            while powershell(script, &folder) != "1" {
                assert!(Instant::now() < deadline, "no window shows the folder");
                std::thread::sleep(Duration::from_millis(200));
            }
        }

        #[test]
        fn a_text_file_opens_in_its_editor_from_the_long_form_of_its_path() {
            if std::env::var_os("CI").is_none() {
                return;
            }
            let (_root, folder) = made("Guides, 100% new & a");
            let plain = shell_path(&folder).join("start-fresh.txt");
            std::fs::write(&plain, "guide").expect("the guide");
            let long = format!(r"\\?\{}", plain.display());
            assert!(!system::start(&long, Instant::now()));
            assert!(system::start(&long, Instant::now() + SOON));
            let deadline = Instant::now() + SOON;
            let script = "$found = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'notepad.exe' -and $_.CommandLine -and $_.CommandLine.EndsWith(' ' + $env:OWNMCP_TEST_FOLDER) }); $found | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; $found.Count";
            while powershell(script, &plain) != "1" {
                assert!(Instant::now() < deadline, "no editor shows the file");
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }
}
