use ownmcp_control::Autostart;
use ownmcp_supervisor::{Engine, Phase, Status, Supervisor, Timing};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

const TIMING: Timing = Timing {
    ready_within: Duration::from_secs(30),
    ping_every: Duration::from_secs(1),
    hang_after: Duration::from_secs(10),
    restart_delay: Duration::from_millis(50),
    burst_limit: 5,
    burst_window: Duration::from_secs(300),
    stop_within: Duration::from_secs(5),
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

impl ownmcp_control::Registry for Entry {
    fn state(&self) -> ownmcp_control::generated::RegistryState {
        ownmcp_control::generated::RegistryState {
            line: 1,
            running: false,
            checked_at: None,
            failure: None,
            file: None,
        }
    }

    fn refresh(&self) {}
}

impl ownmcp_control::Needs for Entry {
    fn need(&self, _: Vec<ownmcp_control::generated::AccountInNeed>, _: bool) {}
}

impl ownmcp_control::UpdateSetting for Entry {
    fn updates(&self) -> bool {
        true
    }

    fn set_updates(&self, _: bool) -> Result<(), String> {
        Ok(())
    }
}

impl ownmcp_control::Work for Entry {
    fn busy(&self, _: bool) {}
}

impl ownmcp_control::Arrivals for Entry {
    fn arrived(&self, _: ownmcp_control::generated::AssistantArrivedParams) -> bool {
        false
    }
}

impl ownmcp_control::Folders for Entry {
    fn open_folder(&self, _: String, answer: Box<dyn FnOnce(ownmcp_control::generated::FolderOpenResultResult) + Send>) {
        answer(ownmcp_control::generated::FolderOpenResultResult::Failed);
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
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../engine/test/own-login-main.ts")
}

#[cfg(windows)]
fn pipe_end_engine() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../engine/test/pipe-end-engine.ts")
}

fn environment(home: &Path) -> Vec<(String, PathBuf)> {
    vec![
        ("HOME".into(), home.into()),
        ("XDG_DATA_HOME".into(), home.join(".local/share")),
        ("LOCALAPPDATA".into(), home.join("AppData/Local")),
    ]
}

fn data_root(home: &Path) -> PathBuf {
    let identifier = "dev.ownmcp.desktop";
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support").join(identifier)
    } else if cfg!(windows) {
        home.join("AppData/Local").join(identifier)
    } else {
        home.join(".local/share").join(identifier)
    }
}

fn desktop(name: &str, refusal: Option<&str>) -> Desktop {
    desktop_with(name, refusal, Arc::new(|_| {}))
}

fn desktop_with(name: &str, refusal: Option<&str>, listener: Arc<dyn Fn(&Status) + Send + Sync>) -> Desktop {
    desktop_at(&main_ts(), home(name), TIMING, refusal, listener)
}

fn home(name: &str) -> PathBuf {
    let root = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
    let home = root.join(format!("ownmcp-control-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&home).expect("a home directory");
    home
}

#[cfg(windows)]
fn desktop_without_next_pipe(name: &str, order: &str, timing: Timing) -> Desktop {
    let home = home(name);
    let local = home.join("AppData/Local");
    std::fs::create_dir_all(&local).expect("a data directory");
    std::fs::write(local.join("no-next-pipe"), order).expect("the order to fail");
    desktop_at(&pipe_end_engine(), home, timing, None, Arc::new(|_| {}))
}

fn desktop_at(program: &Path, home: PathBuf, timing: Timing, refusal: Option<&str>, listener: Arc<dyn Fn(&Status) + Send + Sync>) -> Desktop {
    let one = ONE_ENGINE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let entry = Arc::new(Entry {
        enabled: Mutex::new(false),
        refusal: refusal.map(str::to_owned),
        writes: Mutex::new(Vec::new()),
    });
    let engine = Engine {
        program: PathBuf::from("bun"),
        args: vec![program.into(), "daemon".into(), "--supervised".into()],
        envs: environment(&home).into_iter().map(|(key, value)| (key.into(), value.into())).collect(),
        log: None,
    };
    let supervisor = Supervisor::start(engine, timing, entry.clone(), listener).expect("the supervisor starts");
    let desktop = Desktop {
        _one: one,
        home,
        entry,
        supervisor,
    };
    desktop
        .supervisor
        .wait_until(Duration::from_secs(30), |status| status.phase == Phase::Running && status.endpoint.is_some())
        .unwrap_or_else(|| panic!("the engine is not ready: {:?}", desktop.supervisor.status()));
    desktop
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
    let settings = json!({ "autostart": true, "updates": true });
    assert_eq!((written, read), ((Some(0), settings.clone()), (Some(0), settings)));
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

#[cfg(unix)]
fn attach(endpoint: &str) -> std::io::Result<()> {
    std::os::unix::net::UnixStream::connect(endpoint).map(drop)
}

#[cfg(windows)]
fn attach(endpoint: &str) -> std::io::Result<()> {
    std::fs::OpenOptions::new().read(true).write(true).open(endpoint).map(drop)
}

#[test]
fn a_client_attaches_without_retry_at_the_first_observed_running() {
    let attached = Arc::new(Mutex::new(Vec::new()));
    let record = attached.clone();
    let desktop = desktop_with(
        "attach",
        None,
        Arc::new(move |status: &Status| {
            let mut attached = record.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if let (Phase::Running, Some(endpoint), true) = (status.phase, &status.endpoint, attached.is_empty()) {
                attached.push(attach(endpoint).map_err(|error| error.to_string()));
            }
        }),
    );
    drop(desktop);
    assert_eq!(*attached.lock().unwrap_or_else(std::sync::PoisonError::into_inner), vec![Ok(())]);
}

fn kill(pid: u32) {
    let status = if cfg!(windows) {
        Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).status()
    } else {
        Command::new("kill").args(["-9", &pid.to_string()]).status()
    };
    assert!(status.is_ok_and(|status| status.success()), "the engine {pid} is not killed");
}

fn running_as(desktop: &Desktop, spawns: u32) -> u32 {
    desktop
        .supervisor
        .wait_until(Duration::from_secs(30), |status| status.phase == Phase::Running && status.spawns == spawns)
        .and_then(|status| status.engine)
        .unwrap_or_else(|| panic!("engine {spawns} does not run: {:?}", desktop.supervisor.status()))
}

#[cfg(windows)]
#[test]
fn an_engine_that_can_take_no_connection_any_more_answers_the_last_command_and_the_next_one_answers_too() {
    let desktop = desktop_without_next_pipe("pipe-end", "once", TIMING);
    let last = cli(&desktop, &["settings", "show"]);
    running_as(&desktop, 2);
    let next = cli(&desktop, &["settings", "show"]);
    let shown = (Some(0), json!({ "autostart": false, "updates": true }));
    assert_eq!((last, next, desktop.supervisor.status().crashes), (shown.clone(), shown, 1));
}

#[cfg(windows)]
#[test]
fn engines_that_can_take_no_connection_any_more_one_after_the_other_stay_stopped_after_the_fifth() {
    let desktop = desktop_without_next_pipe("pipe-burst", "always", Timing::PRODUCT);
    for spawns in 1..=5 {
        running_as(&desktop, spawns);
        attach(&desktop.supervisor.status().endpoint.expect("an endpoint")).expect("the last connection");
    }
    desktop
        .supervisor
        .wait_until(Duration::from_secs(30), |status| status.phase == Phase::Stopped && status.retiring.is_none())
        .unwrap_or_else(|| panic!("the supervisor still starts engines: {:?}", desktop.supervisor.status()));
    std::thread::sleep(Timing::PRODUCT.restart_delay * 4);
    let status = desktop.supervisor.status();
    assert_eq!((status.phase, status.spawns, status.crashes, status.engine), (Phase::Stopped, 5, 5, None));
}

#[test]
fn a_value_in_the_data_root_keeps_its_bytes_across_a_restart_a_kill_and_a_burst() {
    let desktop = desktop("canary", None);
    let root = data_root(&desktop.home);
    std::fs::create_dir_all(&root).expect("the data root");
    let canary = root.join("ownmcp-canary");
    let bytes = format!("recognizable value {}", std::process::id()).into_bytes();
    std::fs::write(&canary, &bytes).expect("the canary");
    let mut kept = Vec::new();
    desktop.supervisor.restart();
    let mut engine = running_as(&desktop, 2);
    kept.push(("restart", std::fs::read(&canary).ok()));
    kill(engine);
    engine = running_as(&desktop, 3);
    kept.push(("kill", std::fs::read(&canary).ok()));
    for spawns in 4..=6 {
        kill(engine);
        engine = running_as(&desktop, spawns);
    }
    kill(engine);
    let parked = desktop
        .supervisor
        .wait_until(Duration::from_secs(30), |status| {
            status.phase == Phase::Stopped && status.crashes == 5 && status.retiring.is_none()
        })
        .unwrap_or_else(|| panic!("the burst did not park the engine: {:?}", desktop.supervisor.status()));
    assert_eq!((parked.spawns, parked.crashes, parked.engine), (6, 5, None));
    kept.push(("burst", std::fs::read(&canary).ok()));
    assert_eq!(
        kept,
        vec![("restart", Some(bytes.clone())), ("kill", Some(bytes.clone())), ("burst", Some(bytes))]
    );
}
