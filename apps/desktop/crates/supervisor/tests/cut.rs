use ownmcp_control::Autostart;
use ownmcp_control::generated::FolderOpenResultResult;
use ownmcp_supervisor::{Engine, Phase, Supervisor, Timing};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const WITHIN: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Entry {
    enabled: Mutex<bool>,
    writes: Mutex<Vec<bool>>,
    folders: Mutex<Vec<FolderAnswer>>,
}

type FolderAnswer = Box<dyn FnOnce(FolderOpenResultResult) + Send>;

impl Autostart for Entry {
    fn enabled(&self) -> Result<bool, String> {
        Ok(*self.enabled.lock().expect("the entry"))
    }

    fn set(&self, enabled: bool) -> Result<(), String> {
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
        false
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
    fn open_folder(&self, _: String, answer: FolderAnswer) {
        self.folders.lock().expect("the entry").push(answer);
    }
}

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn scratch(name: &str) -> Scratch {
    let root = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
    let directory = root.join(format!("ownmcp-cut-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&directory).expect("a scratch directory");
    Scratch(directory)
}

fn writes(entry: &Entry) -> Vec<bool> {
    entry.writes.lock().expect("the entry").clone()
}

#[test]
fn an_unfinished_request_at_the_end_of_the_engine_output_reaches_no_handler_and_the_complete_one_before_it_gets_its_reply() {
    let state = scratch("request");
    let entry = Arc::new(Entry::default());
    let engine = Engine {
        program: PathBuf::from(env!("CARGO_BIN_EXE_fixture-engine")),
        args: vec!["cut".into(), state.0.clone().into()],
        envs: Vec::new(),
        log: None,
    };
    let timing = Timing {
        ready_within: Duration::from_secs(30),
        ping_every: Duration::from_secs(1),
        hang_after: Duration::from_secs(60),
        ..Timing::PRODUCT
    };
    let supervisor = Supervisor::start(engine, timing, entry.clone(), Arc::new(|_| {})).expect("the supervisor starts");
    let first = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running && status.engine.is_some())
        .and_then(|status| status.engine)
        .unwrap_or_else(|| panic!("the engine is not ready: {:?}", supervisor.status()));
    let closed = state.0.join(format!("closed-{first}"));
    let deadline = Instant::now() + WITHIN;
    while !closed.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let closed_in_time = closed.exists();
    std::thread::sleep(Duration::from_secs(2));
    let current = supervisor.status();
    supervisor.shutdown();
    let reply: Option<Value> = std::fs::read_to_string(state.0.join(format!("reply-{first}")))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok());
    assert_eq!(
        (closed_in_time, current.spawns, current.engine),
        (true, 1, Some(first)),
        "the first engine did not stay current after it closed its output"
    );
    assert_eq!(
        (reply, writes(&entry)),
        (Some(json!({ "jsonrpc": "2.0", "id": 1, "result": { "enabled": false } })), Vec::new())
    );
}

fn eventually<T>(what: &str, mut found: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + WITHIN;
    loop {
        if let Some(value) = found() {
            return value;
        }
        assert!(Instant::now() < deadline, "no {what} within {WITHIN:?}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn a_folder_that_does_not_open_holds_up_no_other_answer_and_its_late_answer_reaches_only_the_engine_that_asked() {
    let state = scratch("folder");
    let entry = Arc::new(Entry::default());
    let engine = Engine {
        program: PathBuf::from(env!("CARGO_BIN_EXE_fixture-engine")),
        args: vec!["folder".into(), state.0.clone().into()],
        envs: Vec::new(),
        log: None,
    };
    let timing = Timing {
        ready_within: WITHIN,
        ping_every: Duration::from_millis(100),
        hang_after: Duration::from_secs(5),
        ..Timing::PRODUCT
    };
    let desktop = desktop(engine, timing, entry.clone());
    let started = |spawns: u32| {
        desktop
            .supervisor
            .wait_until(WITHIN, |status| status.phase == Phase::Running && status.spawns == spawns)
            .and_then(|status| status.engine)
            .unwrap_or_else(|| panic!("engine {spawns} is not ready: {:?}", desktop.supervisor.status()))
    };
    let folder = || eventually("request for a folder", || entry.folders.lock().expect("the entry").pop());
    let replies = |engine: u32, count: usize| {
        eventually("reply", || {
            let written = std::fs::read_to_string(state.0.join(format!("replies-{engine}"))).unwrap_or_default();
            let lines: Vec<Value> = written.lines().map_while(|line| serde_json::from_str(line).ok()).collect();
            (lines.len() >= count).then_some(lines)
        })
    };
    let shown = json!({ "jsonrpc": "2.0", "id": 2, "result": { "enabled": false } });
    let opened = json!({ "jsonrpc": "2.0", "id": 1, "result": { "result": "opened" } });

    let first = started(1);
    let of_the_first = folder();
    assert_eq!(replies(first, 1), std::slice::from_ref(&shown));
    std::thread::sleep(timing.hang_after + Duration::from_secs(1));
    assert_eq!(started(1), first, "the folder that does not open ended the engine");

    desktop.supervisor.restart();
    let second = started(2);
    let of_the_second = folder();
    replies(second, 1);
    of_the_first(FolderOpenResultResult::Failed);
    of_the_second(FolderOpenResultResult::Opened);
    assert_eq!(replies(second, 2), [shown, opened]);
}

const CUTTER: &str = r#"
const engine = Bun.spawn(["bun", process.env.OWNMCP_CUT_MAIN, "daemon", "--supervised"], { stdin: "pipe", stdout: "inherit", stderr: "inherit" });
const decoder = new TextDecoder();
let rest = "";
reading: for await (const chunk of Bun.stdin.stream()) {
  rest += decoder.decode(chunk, { stream: true });
  for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
    const line = rest.slice(0, end);
    rest = rest.slice(end + 1);
    const reply = line.startsWith("{") && JSON.parse(line).result?.enabled === true;
    engine.stdin.write(reply ? line : `${line}\n`);
    await engine.stdin.flush();
    if (reply) {
      await engine.stdin.end();
      break reading;
    }
  }
}
process.exit(await engine.exited);
"#;

static ONE_ENGINE: Mutex<()> = Mutex::new(());

struct Desktop {
    supervisor: Supervisor,
    _one: MutexGuard<'static, ()>,
}

impl Drop for Desktop {
    fn drop(&mut self) {
        self.supervisor.shutdown();
    }
}

fn desktop(engine: Engine, timing: Timing, entry: Arc<Entry>) -> Desktop {
    let one = ONE_ENGINE.lock().unwrap_or_else(PoisonError::into_inner);
    let supervisor = Supervisor::start(engine, timing, entry, Arc::new(|_| {})).expect("the supervisor starts");
    Desktop { supervisor, _one: one }
}

fn main_ts() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../engine/src/main.ts")
}

fn environment(home: &Path) -> Vec<(String, PathBuf)> {
    vec![
        ("HOME".into(), home.into()),
        ("XDG_DATA_HOME".into(), home.join(".local/share")),
        ("LOCALAPPDATA".into(), home.join("AppData/Local")),
    ]
}

fn cli(home: &Path, args: &[&str]) -> (Option<i32>, Value) {
    ran(&main_ts(), &environment(home), args)
}

fn ran(entry: &Path, envs: &[(String, PathBuf)], args: &[&str]) -> (Option<i32>, Value) {
    let output = Command::new("bun")
        .arg(entry)
        .arg("cli")
        .args(args)
        .arg("--json")
        .envs(envs.iter().map(|(key, value)| (key, value)))
        .output()
        .expect("the command line runs");
    let printed = String::from_utf8_lossy(&output.stdout);
    (
        output.status.code(),
        serde_json::from_str(printed.trim()).unwrap_or(Value::String(printed.into_owned())),
    )
}

#[test]
fn a_reply_of_the_shell_cut_before_its_line_feed_reaches_the_command_line_as_outcome_unknown() {
    let home = scratch("reply");
    let entry = Arc::new(Entry::default());
    let mut envs: Vec<_> = environment(&home.0)
        .into_iter()
        .map(|(key, value)| (key.into(), value.into_os_string()))
        .collect();
    envs.push(("OWNMCP_CUT_MAIN".into(), main_ts().into_os_string()));
    let engine = Engine {
        program: PathBuf::from("bun"),
        args: vec!["-e".into(), CUTTER.into()],
        envs,
        log: None,
    };
    let timing = Timing {
        ready_within: Duration::from_secs(30),
        ping_every: Duration::from_secs(1),
        hang_after: Duration::from_secs(10),
        ..Timing::PRODUCT
    };
    let desktop = desktop(engine, timing, entry.clone());
    let supervisor = &desktop.supervisor;
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running && status.endpoint.is_some())
        .unwrap_or_else(|| panic!("the engine is not ready: {:?}", supervisor.status()));
    let written = cli(&home.0, &["settings", "set", "--autostart", "true"]);
    drop(desktop);
    assert_eq!(
        (written, writes(&entry)),
        (
            (Some(1), json!({ "error": { "_tag": "OutcomeUnknown", "code": "outcome_unknown" } })),
            vec![true]
        )
    );
}

#[test]
fn a_read_that_a_pause_for_an_update_ends_can_be_tried_again_and_the_engine_after_a_failed_update_answers_it() {
    let home = scratch("pause");
    let log = home.0.join("held.log");
    std::fs::write(&log, "").expect("the log of the engine");
    let mut envs = environment(&home.0);
    envs.push(("OWNMCP_HELD_LOG".into(), log.clone()));
    let held = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../engine/test/held-engine.ts");
    let engine = Engine {
        program: PathBuf::from("bun"),
        args: vec![held.clone().into_os_string(), "daemon".into(), "--supervised".into()],
        envs: envs.iter().map(|(key, value)| (key.into(), value.clone().into_os_string())).collect(),
        log: None,
    };
    let timing = Timing {
        ready_within: Duration::from_secs(30),
        ..Timing::PRODUCT
    };
    let desktop = desktop(engine, timing, Arc::new(Entry::default()));
    let supervisor = &desktop.supervisor;
    let ready = |spawns: u32| {
        supervisor
            .wait_until(WITHIN, |status| {
                status.phase == Phase::Running && status.endpoint.is_some() && status.spawns > spawns
            })
            .unwrap_or_else(|| panic!("the engine is not ready: {:?}", supervisor.status()))
    };
    let first = ready(0);
    let read = |held_open: &str| ran(&held, &envs, &["held", "read", "--held", held_open]);
    let (open, after) = std::thread::scope(|calls| {
        let open = calls.spawn(|| read("true"));
        let deadline = Instant::now() + WITHIN;
        while std::fs::read_to_string(&log).expect("the log of the engine").is_empty() {
            assert!(Instant::now() < deadline, "the read did not reach the engine within {WITHIN:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
        let paused = supervisor.pause().expect("the engine stops for the update");
        let open = open.join().expect("the open read");
        drop(paused);
        ready(first.spawns);
        (open, read("false"))
    });
    drop(desktop);
    assert_eq!(
        (open, after),
        (
            (Some(1), json!({ "error": { "_tag": "EngineStopped", "code": "engine_stopped" } })),
            (Some(0), json!({ "held": false }))
        )
    );
}
