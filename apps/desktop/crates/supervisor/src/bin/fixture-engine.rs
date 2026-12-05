use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

fn say(line: &str) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{line}").and_then(|()| stdout.flush());
}

fn record(state: &Path) {
    let variables = ["BUN_BE_BUN", "BUN_OPTIONS", "OWNMCP_FIXTURE_MARK"]
        .map(|name| format!("{name}={}", std::env::var(name).unwrap_or_else(|_| "<unset>".into())))
        .join("\n");
    let _ = std::fs::write(state.join(format!("spawn-{}", std::process::id())), variables);
}

fn serve(state: &Path, pong: bool) {
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        if line == "ping" && std::fs::remove_file(state.join("crash")).is_ok() {
            std::process::exit(3);
        }
        if line == "ping" && pong {
            say("pong");
        }
    }
}

fn flood() -> ! {
    loop {
        for _ in 0..100 {
            say("{");
        }
        say("pong");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn sleeper(state: &Path) {
    if let Ok(exe) = std::env::current_exe()
        && let Ok(child) = Command::new(exe).arg("sleeper").arg(state).stdin(Stdio::null()).stdout(Stdio::null()).spawn()
    {
        let _ = std::fs::write(state.join("grandchild"), child.id().to_string());
    }
}

#[cfg(unix)]
fn keeper(state: &Path) {
    use std::os::unix::process::CommandExt;
    if let Ok(exe) = std::env::current_exe()
        && let Ok(child) = Command::new(exe)
            .arg("keeper")
            .arg(state)
            .arg(std::process::id().to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .process_group(0)
            .spawn()
    {
        let _ = std::fs::write(state.join("keeper"), child.id().to_string());
    }
}

#[cfg(unix)]
fn keep(state: &Path, group: i32) {
    use std::os::unix::process::CommandExt;
    if let Ok(exe) = std::env::current_exe()
        && let Ok(member) = Command::new(exe)
            .arg("sleeper")
            .arg(state)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .process_group(group)
            .spawn()
    {
        let _ = std::fs::write(state.join("member"), member.id().to_string());
    }
    std::thread::sleep(Duration::from_secs(60));
}

#[cfg(unix)]
fn wander() {
    if let Some(parent) = rustix::process::getppid()
        && let Ok(group) = rustix::process::getpgid(Some(parent))
    {
        let _ = rustix::process::setpgid(None, Some(group));
    }
}

#[cfg(unix)]
fn close_stdout() -> bool {
    std::fs::File::open("/dev/null").is_ok_and(|null| rustix::stdio::dup2_stdout(&null).is_ok())
}

#[cfg(unix)]
fn close_stdin() {
    if let Ok(null) = std::fs::File::open("/dev/null") {
        let _ = rustix::stdio::dup2_stdin(&null);
    }
}

#[cfg(windows)]
fn close_stdin() {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE};
    unsafe { CloseHandle(GetStdHandle(STD_INPUT_HANDLE)) };
}

fn pong_forever() -> ! {
    loop {
        say("pong");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(windows)]
fn close_stdout() -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_OUTPUT_HANDLE};
    unsafe { CloseHandle(GetStdHandle(STD_OUTPUT_HANDLE)) != 0 }
}

const REQUEST_AND_CUT_REQUEST: &str = concat!(
    r#"{"jsonrpc":"2.0","id":1,"method":"autostart.show","params":{}}"#,
    "\n",
    r#"{"jsonrpc":"2.0","id":2,"method":"autostart.set","params":{"enabled":true}}"#
);

fn cut(state: &Path) {
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(REQUEST_AND_CUT_REQUEST.as_bytes()).and_then(|()| stdout.flush());
    drop(stdout);
    let mut lines = std::io::stdin().lock().lines().map_while(Result::ok);
    if let Some(reply) = lines.find(|line| line.starts_with('{')) {
        let _ = std::fs::write(state.join(format!("reply-{}", std::process::id())), reply);
    }
    if close_stdout() {
        let _ = std::fs::write(state.join(format!("closed-{}", std::process::id())), "");
    }
    lines.for_each(drop);
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mode = args.next().unwrap_or_default();
    let state = PathBuf::from(args.next().unwrap_or_default());
    if mode == "sleeper" {
        std::thread::sleep(Duration::from_secs(60));
        return;
    }
    if mode == "orphan" && !state.join("grandchild").exists() {
        sleeper(&state);
        std::process::exit(3);
    }
    if mode == "family" {
        sleeper(&state);
    }
    #[cfg(unix)]
    if mode == "keeper" {
        let group = args.next().and_then(|group| group.parse().ok());
        if let Some(group) = group {
            keep(&state, group);
            return;
        }
        if !state.join("keeper").exists() {
            keeper(&state);
        }
    }
    record(&state);
    if mode != "unready" {
        say(&format!("ready {}", state.join("engine.sock").display()));
    }
    match mode.as_str() {
        "crash" => std::process::exit(3),
        "flood" => flood(),
        "closed" => {
            close_stdin();
            pong_forever();
        }
        "silent" => serve(&state, false),
        "cut" => cut(&state),
        #[cfg(unix)]
        "wanderer" => {
            wander();
            serve(&state, true);
            std::thread::sleep(Duration::from_secs(60));
        }
        "deaf" => {
            serve(&state, true);
            std::thread::sleep(Duration::from_secs(60));
        }
        "family" => {
            serve(&state, true);
            std::thread::sleep(Duration::from_secs(60));
        }
        "mute" => {
            close_stdout();
            serve(&state, false);
            std::thread::sleep(Duration::from_secs(60));
        }
        "brief" => {
            std::thread::sleep(Duration::from_millis(150));
            std::process::exit(3);
        }
        _ => serve(&state, true),
    }
}
