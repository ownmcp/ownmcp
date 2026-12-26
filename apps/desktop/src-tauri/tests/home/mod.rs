use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::rc::Rc;
use std::time::{Duration, Instant};

use tempfile::TempDir;

pub struct Home {
    folder: TempDir,
    killed: Rc<Cell<bool>>,
}

pub struct Shell {
    pub child: Child,
    killed: Rc<Cell<bool>>,
}

impl Drop for Shell {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            self.killed.set(true);
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

pub fn home(name: &str) -> Home {
    let base = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
    let folder = tempfile::Builder::new()
        .prefix(&format!("ownmcp-{name}-"))
        .tempdir_in(base)
        .unwrap_or_else(|error| panic!("the test cannot create a home: {error}"));
    Home { folder, killed: Rc::default() }
}

impl Home {
    pub fn path(&self) -> &Path {
        self.folder.path()
    }

    pub fn shell(&self, child: Child) -> Shell {
        Shell {
            child,
            killed: Rc::clone(&self.killed),
        }
    }

    #[cfg(windows)]
    fn end_the_webview(&self) {
        let script = r#"
            $ended = @(Get-CimInstance Win32_Process |
                Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:OWNMCP_TEST_WEBVIEW) } |
                ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue })
            $ended | Stop-Process -Force -ErrorAction SilentlyContinue
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $ended | Where-Object { -not $_.WaitForExit([Math]::Max(0, 60000 - $clock.ElapsedMilliseconds)) } | ForEach-Object { "$($_.Name) $($_.Id)" }
        "#;
        let left = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("OWNMCP_TEST_WEBVIEW", self.path().join("webview"))
            .output()
            .map_or_else(|error| error.to_string(), |output| String::from_utf8_lossy(&output.stdout).into_owned());
        assert!(
            std::thread::panicking() || left.trim().is_empty(),
            "the web view still runs 60 s after the test ended it: {left}"
        );
    }

    fn has_a_process(&self) -> bool {
        let home = self.path().to_string_lossy();
        std::fs::read_dir("/proc").is_ok_and(|entries| {
            entries
                .filter_map(Result::ok)
                .filter_map(|entry| std::fs::read(entry.path().join("environ")).ok())
                .any(|environ| String::from_utf8_lossy(&environ).contains(&*home))
        })
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        #[cfg(windows)]
        if self.killed.get() {
            self.end_the_webview();
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.has_a_process() || std::fs::remove_dir_all(self.path()).is_err() {
            if Instant::now() > deadline {
                assert!(std::thread::panicking(), "{} is still in use after 10 s", self.path().display());
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
