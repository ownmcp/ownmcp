use ownmcp_control::Autostart;
use ownmcp_supervisor::{Engine, Phase, Supervisor, Timing};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

const TIMING: Timing = Timing {
    ping_every: Duration::from_secs(1),
    hang_after: Duration::from_secs(10),
    restart_delay: Duration::from_millis(50),
    burst_limit: 5,
    burst_window: Duration::from_secs(30),
    stop_grace: Duration::from_secs(2),
    stop_acknowledged_within: Duration::from_secs(5),
    end_within: Duration::from_secs(5),
};

struct Entry {
    enabled: Mutex<bool>,
    refusal: Option<String>,
    writes: Mutex<Vec<bool>>,
}

impl Autostart for Entry {
    fn enabled(&self) -> Result<bool, String> {
        Ok(*self.enabled.lock().expect("the entry"))
    }

    fn set(&self, enabled: bool) -> Result<(), String> {
        if let Some(reason) = &self.refusal {
            return Err(reason.clone());
        }
        self.writes.lock().expect("the entry").push(enabled);
        *self.enabled.lock().expect("the entry") = enabled;
        Ok(())
    }
}

static ONE_ENGINE: Mutex<()> = Mutex::new(());

struct Desktop {
    _one: MutexGuard<'static, ()>,
    home: PathBuf,
    entry: Arc<Entry>,
    supervisor: Supervisor,
}

impl Drop for Desktop {
    fn drop(&mut self) {
        self.supervisor.shutdown();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

fn main_ts() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../engine/src/main.ts")
}

fn environment(home: &Path) -> Vec<(String, PathBuf)> {
    vec![("HOME".into(), home.into()), ("XDG_DATA_HOME".into(), home.join(".local/share"))]
}

fn desktop(name: &str, refusal: Option<&str>) -> Desktop {
    let one = ONE_ENGINE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
    let home = root.join(format!("ownmcp-control-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&home).expect("a home directory");
    let entry = Arc::new(Entry {
        enabled: Mutex::new(false),
        refusal: refusal.map(str::to_owned),
        writes: Mutex::new(Vec::new()),
    });
    let engine = Engine {
        program: PathBuf::from("bun"),
        args: vec![main_ts().into(), "daemon".into(), "--supervised".into()],
        envs: environment(&home).into_iter().map(|(key, value)| (key.into(), value.into())).collect(),
        log: None,
    };
    let supervisor = Supervisor::start(engine, TIMING, entry.clone(), Arc::new(|_| {})).expect("the supervisor starts");
    supervisor
        .wait_until(Duration::from_secs(30), |status| status.phase == Phase::Running && status.endpoint.is_some())
        .unwrap_or_else(|| panic!("the engine is not ready: {:?}", supervisor.status()));
    Desktop {
        _one: one,
        home,
        entry,
        supervisor,
    }
}

fn cli(desktop: &Desktop, args: &[&str]) -> (Option<i32>, Value) {
    let output = Command::new("bun")
        .arg(main_ts())
        .arg("cli")
        .args(args)
        .arg("--json")
        .envs(environment(&desktop.home))
        .output()
        .expect("the command line runs");
    let printed = String::from_utf8_lossy(&output.stdout);
    (
        output.status.code(),
        serde_json::from_str(printed.trim()).unwrap_or(Value::String(printed.into_owned())),
    )
}

#[test]
fn the_engine_writes_the_setting_through_the_handler_of_the_shell_and_reads_it_back() {
    let desktop = desktop("write", None);
    let written = cli(&desktop, &["settings", "set", "--autostart", "true"]);
    let read = cli(&desktop, &["settings", "show"]);
    assert_eq!(
        (written, read),
        ((Some(0), json!({ "autostart": true })), (Some(0), json!({ "autostart": true })))
    );
    assert_eq!(*desktop.entry.writes.lock().expect("the entry"), vec![true]);
}

#[test]
fn a_refusal_of_the_shell_reaches_the_command_line_as_setting_refused() {
    let desktop = desktop("refusal", Some("locked"));
    let refused = cli(&desktop, &["settings", "set", "--autostart", "true"]);
    assert_eq!(
        refused,
        (
            Some(1),
            json!({ "error": { "_tag": "SettingRefused", "setting": "autostart", "code": "setting_refused" } })
        )
    );
    assert!(desktop.entry.writes.lock().expect("the entry").is_empty());
}
