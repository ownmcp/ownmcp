use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const REMOVED_VARIABLES: [&str; 3] = ["BUN_BE_BUN", "BUN_OPTIONS", "ICU_DATA"];

pub const ENGINE: &str = if cfg!(windows) { "ownmcp-engine.exe" } else { "ownmcp-engine" };

pub const INCOMPLETE: i32 = 75;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Cli,
    Stdio,
    NativeHost,
}

impl Role {
    pub const fn mode(self) -> &'static str {
        match self {
            Role::Cli => "cli",
            Role::Stdio => "stdio",
            Role::NativeHost => "native-host",
        }
    }
}

#[cfg(unix)]
pub fn engine_beside(launcher: &Path) -> std::io::Result<PathBuf> {
    Ok(launcher.canonicalize()?.with_file_name(ENGINE))
}

#[cfg(windows)]
pub fn engine_beside(launcher: &Path) -> std::io::Result<PathBuf> {
    Ok(launcher.with_file_name(ENGINE))
}

pub fn engine_command(engine: &Path, role: Role, arguments: impl IntoIterator<Item = OsString>) -> Command {
    let mut command = Command::new(engine);
    command.arg(role.mode()).args(arguments);
    for variable in REMOVED_VARIABLES {
        command.env_remove(variable);
    }
    command
}

pub fn launch(role: Role) -> ! {
    let code = run(role).unwrap_or_else(|reason| {
        eprintln!("{reason}");
        INCOMPLETE
    });
    std::process::exit(code)
}

fn run(role: Role) -> Result<i32, String> {
    let launcher = std::env::current_exe().map_err(|error| format!("OwnMCP cannot find its own executable: {error}"))?;
    let engine = engine_beside(&launcher).map_err(|error| format!("OwnMCP cannot resolve {}: {error}", launcher.display()))?;
    if !engine.is_file() {
        return Err(format!("OwnMCP is incomplete: {} is missing. Install OwnMCP again.", engine.display()));
    }
    start(engine_command(&engine, role, std::env::args_os().skip(1)), &engine)
}

#[cfg(unix)]
fn start(mut command: Command, engine: &Path) -> Result<i32, String> {
    use std::os::unix::process::CommandExt;
    let error = command.exec();
    Err(format!("OwnMCP cannot start {}: {error}", engine.display()))
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod handles {
    type Handle = *mut std::ffi::c_void;

    const STD_HANDLES: [u32; 3] = [-10i32 as u32, -11i32 as u32, -12i32 as u32];
    const HANDLE_FLAG_INHERIT: u32 = 1;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetStdHandle(which: u32) -> Handle;
        fn SetHandleInformation(handle: Handle, mask: u32, flags: u32) -> i32;
    }

    pub fn keep_standard_handles_private() {
        for which in STD_HANDLES {
            let handle = unsafe { GetStdHandle(which) };
            if !handle.is_null() && handle as isize != -1 {
                unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
            }
        }
    }
}

#[cfg(windows)]
fn start(mut command: Command, engine: &Path) -> Result<i32, String> {
    handles::keep_standard_handles_private();
    let status = command.status().map_err(|error| format!("OwnMCP cannot start {}: {error}", engine.display()))?;
    Ok(status.code().unwrap_or(1))
}
