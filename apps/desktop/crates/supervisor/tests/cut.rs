use ownmcp_control::Autostart;
use ownmcp_supervisor::{Engine, Phase, Supervisor, Timing};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WITHIN: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Entry {
    enabled: Mutex<bool>,
    writes: Mutex<Vec<bool>>,
}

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

const CUTTER: &str = r#"
const engine = Bun.spawn(["bun", process.env.OWNMCP_CUT_MAIN, "daemon", "--supervised"], { stdin: "pipe", stdout: "inherit", stderr: "inherit" });
const decoder = new TextDecoder();
let rest = "";
reading: for await (const chunk of Bun.stdin.stream()) {
  rest += decoder.decode(chunk, { stream: true });
  for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
    const line = rest.slice(0, end);
    rest = rest.slice(end + 1);
    const reply = line.startsWith("{") && /"(result|error)":/.test(line);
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

fn main_ts() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../engine/src/main.ts")
}

fn environment(home: &Path) -> Vec<(String, PathBuf)> {
    vec![("HOME".into(), home.into()), ("XDG_DATA_HOME".into(), home.join(".local/share"))]
}

fn cli(home: &Path, args: &[&str]) -> (Option<i32>, Value) {
    let output = Command::new("bun")
        .arg(main_ts())
        .arg("cli")
        .args(args)
        .arg("--json")
        .envs(environment(home))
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
    let supervisor = Supervisor::start(engine, timing, entry.clone(), Arc::new(|_| {})).expect("the supervisor starts");
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running && status.endpoint.is_some())
        .unwrap_or_else(|| panic!("the engine is not ready: {:?}", supervisor.status()));
    let written = cli(&home.0, &["settings", "set", "--autostart", "true"]);
    supervisor.shutdown();
    assert_eq!(
        (written, writes(&entry)),
        (
            (Some(1), json!({ "error": { "_tag": "OutcomeUnknown", "code": "outcome_unknown" } })),
            vec![true]
        )
    );
}
