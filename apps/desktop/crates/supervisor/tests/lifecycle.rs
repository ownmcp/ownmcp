use ownmcp_control::Autostart;
use ownmcp_supervisor::{Engine, Phase, RestartRefused, Retirement, Status, StopNotAcknowledged, Supervisor, Timing, Tree};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
#[cfg(unix)]
use std::sync::Barrier;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TIMING: Timing = Timing {
    ready_within: Duration::from_secs(2),
    ping_every: Duration::from_millis(50),
    hang_after: Duration::from_secs(1),
    restart_delay: Duration::from_millis(50),
    burst_limit: 5,
    burst_window: Duration::from_secs(30),
    stop_within: Duration::from_secs(1),
};

const UNPARKED: Timing = Timing {
    burst_limit: u32::MAX,
    ..TIMING
};

const WITHIN: Duration = Duration::from_secs(20);

struct Off;

impl Autostart for Off {
    fn enabled(&self) -> Result<bool, String> {
        Ok(false)
    }

    fn set(&self, _enabled: bool) -> Result<(), String> {
        Ok(())
    }
}

impl ownmcp_control::Registry for Off {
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

impl ownmcp_control::Needs for Off {
    fn need(&self, _: Vec<ownmcp_control::generated::AccountInNeed>, _: bool) {}
}

impl ownmcp_control::UpdateSetting for Off {
    fn updates(&self) -> bool {
        true
    }

    fn set_updates(&self, _: bool) -> Result<(), String> {
        Ok(())
    }
}

impl ownmcp_control::Work for Off {
    fn busy(&self, _: bool) {}
}

impl ownmcp_control::Arrivals for Off {
    fn arrived(&self, _: ownmcp_control::generated::AssistantArrivedParams) -> bool {
        false
    }
}

impl ownmcp_control::Folders for Off {
    fn open_folder(&self, _: String, answer: Box<dyn FnOnce(ownmcp_control::generated::FolderOpenResultResult) + Send>) {
        answer(ownmcp_control::generated::FolderOpenResultResult::Failed);
    }
}

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn scratch(name: &str) -> Scratch {
    let directory = std::env::temp_dir().join(format!("ownmcp-supervisor-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&directory).expect("a scratch directory");
    Scratch(directory)
}

fn supervise(mode: &str, state: &Path, envs: &[(&str, &str)]) -> Supervisor {
    supervise_with(mode, state, envs, UNPARKED, Arc::new(|_: &Status| {}))
}

fn supervise_with(mode: &str, state: &Path, envs: &[(&str, &str)], timing: Timing, listener: Arc<dyn Fn(&Status) + Send + Sync>) -> Supervisor {
    supervise_logged(mode, state, envs, timing, listener, None)
}

fn supervise_logged(
    mode: &str,
    state: &Path,
    envs: &[(&str, &str)],
    timing: Timing,
    listener: Arc<dyn Fn(&Status) + Send + Sync>,
    log: Option<PathBuf>,
) -> Supervisor {
    let engine = Engine {
        program: PathBuf::from(env!("CARGO_BIN_EXE_fixture-engine")),
        args: vec![mode.into(), state.into()],
        envs: envs.iter().map(|(key, value)| ((*key).into(), (*value).into())).collect(),
        log,
    };
    Supervisor::start(engine, timing, Arc::new(Off), listener).expect("the supervisor starts")
}

fn alive(pid: u32) -> bool {
    if cfg!(windows) {
        Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .is_ok_and(|listing| String::from_utf8_lossy(&listing.stdout).split_whitespace().any(|word| word == pid.to_string()))
    } else {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .is_ok_and(|status| status.success())
    }
}

fn gone_within(pid: u32, within: Duration) -> bool {
    let deadline = Instant::now() + within;
    while alive(pid) {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    true
}

fn recorded(state: &Path, name: &str) -> u32 {
    let file = state.join(name);
    let deadline = Instant::now() + WITHIN;
    loop {
        if let Some(pid) = std::fs::read_to_string(&file).ok().and_then(|text| text.trim().parse().ok()) {
            return pid;
        }
        assert!(Instant::now() < deadline, "no pid in {} within {WITHIN:?}", file.display());
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(unix)]
struct Kept(std::process::Child);

#[cfg(unix)]
impl Drop for Kept {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(unix)]
fn keep(state: &Path, ready: &Status) -> (Kept, u32) {
    let keeper = Command::new(env!("CARGO_BIN_EXE_fixture-engine"))
        .arg("keeper")
        .arg(state)
        .arg(ready.engine.expect("an engine pid").to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .expect("the keeper starts");
    (Kept(keeper), recorded(state, "member"))
}

fn running(supervisor: &Supervisor) -> Status {
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running && status.endpoint.is_some())
        .unwrap_or_else(|| panic!("the engine is not ready: {:?}", supervisor.status()))
}

fn restart_when_held(supervisor: &Supervisor, stopped: &Status) -> Result<(), RestartRefused> {
    let deadline = Instant::now() + WITHIN;
    loop {
        match supervisor.restart_stopped(stopped.stops) {
            Err(RestartRefused::NotStopped) => {
                let now = supervisor.status();
                if (now.phase, now.stops, now.spawns) != (Phase::Stopped, stopped.stops, stopped.spawns) || Instant::now() >= deadline {
                    return Err(RestartRefused::NotStopped);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            answer => return answer,
        }
    }
}

fn running_past_late_starts(supervisor: &Supervisor) -> Status {
    loop {
        let status = supervisor
            .wait_until(WITHIN, |status| {
                (status.phase == Phase::Running && status.endpoint.is_some()) || (status.phase == Phase::Stopped && status.retiring.is_none())
            })
            .unwrap_or_else(|| panic!("the engine is neither ready nor stopped: {:?}", supervisor.status()));
        if status.phase == Phase::Running {
            return status;
        }
        assert_eq!(restart_when_held(supervisor, &status), Ok(()));
    }
}

#[test]
fn a_started_engine_reports_its_endpoint() {
    let state = scratch("ready");
    let supervisor = supervise("normal", &state.0, &[]);
    let ready = running(&supervisor);
    assert_eq!(ready.endpoint, Some(state.0.join("engine.sock").display().to_string()));
    supervisor.shutdown();
}

fn text_within(file: &Path) -> String {
    let deadline = Instant::now() + WITHIN;
    loop {
        if let Some(text) = std::fs::read_to_string(file).ok().filter(|text| !text.is_empty()) {
            return text;
        }
        assert!(Instant::now() < deadline, "no text in {} within {WITHIN:?}", file.display());
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn each_start_hands_the_engine_a_new_key_in_its_first_line_and_nowhere_else() {
    let state = scratch("key");
    let log = state.0.join("engine.log");
    let supervisor = supervise_logged("normal", &state.0, &[], UNPARKED, Arc::new(|_: &Status| {}), Some(log.clone()));
    let handed = |status: &Status| {
        let pid = status.engine.expect("an engine pid");
        let key = status.key.as_ref().expect("a key").reveal().to_owned();
        assert_eq!(text_within(&state.0.join(format!("first-{pid}"))), format!("key {key}"));
        let mut beside = vec![format!("{status:?}"), text_within(&log)];
        if cfg!(target_os = "linux") {
            assert!(std::fs::File::open(format!("/proc/{pid}/fd/0")).is_err());
            beside.extend(
                ["environ", "cmdline"].map(|name| String::from_utf8_lossy(&std::fs::read(format!("/proc/{pid}/{name}")).expect("the process")).into_owned()),
            );
        }
        assert_eq!((key.len(), beside.iter().filter(|text| text.contains(&key)).count()), (64, 0));
        key
    };
    let first = handed(&running(&supervisor));
    supervisor.restart();
    let second = supervisor
        .wait_until(WITHIN, |status| status.spawns == 2 && status.phase == Phase::Running)
        .expect("the engine starts again");
    assert_ne!(first, handed(&second));
    supervisor.shutdown();
}

#[test]
fn the_engine_starts_without_the_bun_variables_the_icu_folder_and_the_bus_address_of_the_linux_shell() {
    if std::env::var_os("OWNMCP_FIXTURE_MARK").is_none() {
        let again = Command::new(std::env::current_exe().expect("the test binary"))
            .args([
                "the_engine_starts_without_the_bun_variables_the_icu_folder_and_the_bus_address_of_the_linux_shell",
                "--exact",
            ])
            .envs([
                ("BUN_BE_BUN", "1"),
                ("BUN_OPTIONS", "--preload ./pre.ts"),
                ("ICU_DATA", "/nonexistent"),
                ("DBUS_SYSTEM_BUS_ADDRESS", "unix:path=/nonexistent"),
                ("OWNMCP_FIXTURE_MARK", "kept"),
            ])
            .output()
            .expect("the test starts again");
        let said = String::from_utf8_lossy(&again.stdout);
        assert!(again.status.success() && said.contains("1 passed"), "{said}");
        return;
    }
    let state = scratch("env");
    let supervisor = supervise("normal", &state.0, &[]);
    let pid = running(&supervisor).engine.expect("an engine pid");
    let recorded = std::fs::read_to_string(state.0.join(format!("spawn-{pid}"))).expect("the engine recorded its environment");
    supervisor.shutdown();
    let bus = if cfg!(target_os = "linux") { "<unset>" } else { "unix:path=/nonexistent" };
    assert_eq!(
        recorded,
        format!("BUN_BE_BUN=<unset>\nBUN_OPTIONS=<unset>\nICU_DATA=<unset>\nDBUS_SYSTEM_BUS_ADDRESS={bus}\nOWNMCP_FIXTURE_MARK=kept")
    );
}

#[test]
fn a_crashing_engine_restarts_up_to_the_burst_limit_then_stays_stopped_until_a_restart() {
    let state = scratch("burst");
    let supervisor = supervise_with("crash", &state.0, &[], TIMING, Arc::new(|_: &Status| {}));
    let stopped = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped)
        .expect("the supervisor parks the engine");
    assert_eq!(
        (stopped.spawns, stopped.crashes, stopped.engine),
        (TIMING.burst_limit, TIMING.burst_limit, None)
    );
    supervisor.restart();
    assert!(supervisor.wait_until(WITHIN, |status| status.spawns > TIMING.burst_limit).is_some());
    supervisor.shutdown();
}

#[test]
fn an_engine_that_stops_answering_is_ended_and_started_once_more() {
    let state = scratch("hang");
    let supervisor = supervise("silent", &state.0, &[]);
    let silent = running(&supervisor);
    let first = silent.engine.expect("an engine pid");
    let next = supervisor
        .wait_until(WITHIN, |status| status.spawns > silent.spawns && status.engine.is_some())
        .unwrap_or_else(|| panic!("no next engine starts: {:?}", supervisor.status()));
    assert_ne!(next.engine, Some(first));
    assert!(gone_within(first, WITHIN), "the silent engine {first} still runs");
    supervisor.shutdown();
}

struct SlowEntry {
    takes: Duration,
    answered: std::sync::atomic::AtomicBool,
}

impl Autostart for SlowEntry {
    fn enabled(&self) -> Result<bool, String> {
        std::thread::sleep(self.takes);
        self.answered.store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(false)
    }

    fn set(&self, _enabled: bool) -> Result<(), String> {
        Ok(())
    }
}

impl ownmcp_control::Registry for SlowEntry {
    fn state(&self) -> ownmcp_control::generated::RegistryState {
        ownmcp_control::Registry::state(&Off)
    }

    fn refresh(&self) {}
}

impl ownmcp_control::Needs for SlowEntry {
    fn need(&self, _: Vec<ownmcp_control::generated::AccountInNeed>, _: bool) {}
}

impl ownmcp_control::UpdateSetting for SlowEntry {
    fn updates(&self) -> bool {
        true
    }

    fn set_updates(&self, _: bool) -> Result<(), String> {
        Ok(())
    }
}

impl ownmcp_control::Work for SlowEntry {
    fn busy(&self, _: bool) {}
}

impl ownmcp_control::Arrivals for SlowEntry {
    fn arrived(&self, _: ownmcp_control::generated::AssistantArrivedParams) -> bool {
        false
    }
}

impl ownmcp_control::Folders for SlowEntry {
    fn open_folder(&self, _: String, answer: Box<dyn FnOnce(ownmcp_control::generated::FolderOpenResultResult) + Send>) {
        answer(ownmcp_control::generated::FolderOpenResultResult::Failed);
    }
}

#[test]
fn an_engine_that_answers_stays_while_the_supervisor_itself_stands_still_past_the_ping_limit() {
    let state = scratch("gap");
    let engine = Engine {
        program: PathBuf::from(env!("CARGO_BIN_EXE_fixture-engine")),
        args: vec!["asking".into(), state.0.clone().into()],
        envs: Vec::new(),
        log: None,
    };
    let entry = Arc::new(SlowEntry {
        takes: UNPARKED.hang_after * 2,
        answered: std::sync::atomic::AtomicBool::new(false),
    });
    let supervisor = Supervisor::start(engine, UNPARKED, entry.clone(), Arc::new(|_: &Status| {})).expect("the supervisor starts");
    let first = running(&supervisor);
    let deadline = Instant::now() + WITHIN;
    while !entry.answered.load(std::sync::atomic::Ordering::SeqCst) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    let next = supervisor.wait_until(UNPARKED.hang_after / 2, |status| status.engine != first.engine);
    let status = supervisor.status();
    supervisor.shutdown();
    assert!(entry.answered.load(std::sync::atomic::Ordering::SeqCst), "the supervisor never stood still");
    assert!(next.is_none(), "the living engine was ended: {status:?}");
}

#[test]
fn an_engine_that_answers_no_ping_until_it_is_ready_stays_past_the_ping_limit() {
    let state = scratch("blocked");
    let timing = Timing {
        ready_within: WITHIN,
        hang_after: Duration::from_millis(500),
        ..UNPARKED
    };
    let supervisor = supervise_with("late", &state.0, &[], timing, Arc::new(|_: &Status| {}));
    let started = supervisor.wait_until(WITHIN, |status| status.engine.is_some()).expect("an engine starts");
    std::thread::sleep(timing.hang_after * 3);
    std::fs::write(state.0.join("go"), "").expect("the engine may get ready");
    let ready = running(&supervisor);
    supervisor.shutdown();
    assert_eq!((ready.engine, ready.spawns), (started.engine, 1));
}

#[test]
fn shutdown_ends_the_engine_and_the_processes_it_started() {
    let state = scratch("tree");
    let supervisor = supervise("family", &state.0, &[]);
    let engine = running(&supervisor).engine.expect("an engine pid");
    let grandchild_file = state.0.join("grandchild");
    let deadline = Instant::now() + WITHIN;
    while !grandchild_file.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let grandchild: u32 = std::fs::read_to_string(&grandchild_file)
        .expect("the engine started a child")
        .trim()
        .parse()
        .expect("a pid");
    assert!(alive(grandchild));
    supervisor.shutdown();
    assert_eq!(supervisor.status().phase, Phase::Ended);
    assert!(gone_within(engine, WITHIN), "the engine {engine} still runs");
    assert!(gone_within(grandchild, WITHIN), "the engine's child {grandchild} still runs");
}

#[test]
fn a_stop_that_the_engine_does_not_acknowledge_refuses_the_pause_and_keeps_an_engine_running() {
    let state = scratch("unacknowledged");
    let supervisor = supervise("deaf", &state.0, &[]);
    let deaf = running(&supervisor);
    let first = deaf.engine.expect("an engine pid");
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    let after = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running && status.spawns > deaf.spawns)
        .unwrap_or_else(|| panic!("no engine runs again: {:?}", supervisor.status()));
    assert_ne!(after.engine, Some(first));
    assert_eq!((after.failed_stops, after.retiring), (deaf.failed_stops + 1, None));
    assert!(gone_within(first, WITHIN), "the deaf engine {first} still runs");
    supervisor.shutdown();
}

#[test]
fn an_engine_that_answers_pings_but_never_says_ready_is_ended_at_its_startup_deadline() {
    let state = scratch("unready");
    let seen: Arc<Mutex<Vec<Status>>> = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let listener = Arc::new(move |status: &Status| record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(status.clone()));
    let timing = Timing {
        ready_within: Duration::from_millis(300),
        ..UNPARKED
    };
    let supervisor = supervise_with("unready", &state.0, &[], timing, listener);
    let started = supervisor.wait_until(WITHIN, |status| status.engine.is_some()).expect("an engine starts");
    let first = started.engine.expect("an engine pid");
    let next = supervisor
        .wait_until(WITHIN, |status| status.spawns > started.spawns && status.engine.is_some())
        .unwrap_or_else(|| panic!("the unready engine was not replaced: {:?}", supervisor.status()));
    supervisor.shutdown();
    assert_eq!(next.crashes - started.crashes, next.spawns - started.spawns, "{next:?}");
    assert!(gone_within(first, WITHIN), "the unready engine {first} still runs");
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    assert!(seen.iter().all(|status| status.phase != Phase::Running), "{seen:?}");
}

#[test]
fn a_ready_frame_read_after_the_startup_deadline_publishes_no_running_engine() {
    let state = scratch("late");
    let seen: Arc<Mutex<Vec<Status>>> = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let listener = Arc::new(move |status: &Status| {
        if status.phase == Phase::Starting && status.spawns == 1 {
            std::thread::sleep(Duration::from_millis(600));
        }
        record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(status.clone());
    });
    let timing = Timing {
        ready_within: Duration::from_millis(300),
        ..UNPARKED
    };
    let supervisor = supervise_with("normal", &state.0, &[], timing, listener);
    let replaced = supervisor.wait_until(WITHIN, |status| status.phase == Phase::Running);
    supervisor.shutdown();
    assert!(
        replaced.is_some_and(|status| status.spawns > 1),
        "the late engine was not replaced: {:?}",
        supervisor.status()
    );
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    assert!(seen.iter().all(|status| status.phase != Phase::Running || status.spawns != 1), "{seen:?}");
}

#[test]
fn an_engine_that_closes_its_input_and_still_answers_is_ended() {
    let state = scratch("closed");
    let supervisor = supervise("closed", &state.0, &[]);
    let closed = running(&supervisor);
    let first = closed.engine.expect("an engine pid");
    let next = supervisor.wait_until(WITHIN, |status| status.spawns > closed.spawns && status.engine.is_some());
    supervisor.shutdown();
    assert!(next.is_some(), "the engine without input was not replaced: {:?}", supervisor.status());
    assert!(gone_within(first, WITHIN), "the engine without input {first} still runs");
}

#[test]
fn a_pause_after_the_burst_limit_resumes_into_the_stopped_engine_until_a_restart() {
    let state = scratch("burst-pause");
    let supervisor = supervise_with("crash", &state.0, &[], TIMING, Arc::new(|_: &Status| {}));
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped)
        .expect("the supervisor parks the engine");
    drop(supervisor.pause().expect("a parked engine acknowledges a pause"));
    let resumed = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped)
        .unwrap_or_else(|| panic!("the resume left the stopped state: {:?}", supervisor.status()));
    assert!(
        supervisor
            .wait_until(Duration::from_millis(1000), |status| status.spawns > TIMING.burst_limit)
            .is_none(),
        "an engine started without a restart: {:?}",
        supervisor.status()
    );
    assert_eq!(resumed.spawns, TIMING.burst_limit);
    supervisor.restart();
    assert!(supervisor.wait_until(WITHIN, |status| status.spawns > TIMING.burst_limit).is_some());
    supervisor.shutdown();
}

#[test]
fn an_engine_that_reads_no_control_reply_is_ended_and_shutdown_still_answers() {
    let state = scratch("flood");
    let supervisor = supervise("flood", &state.0, &[]);
    let flooding = running(&supervisor);
    let first = flooding.engine.expect("an engine pid");
    let next = supervisor.wait_until(WITHIN, |status| status.spawns > flooding.spawns && status.engine.is_some());
    supervisor.shutdown();
    let ended = supervisor.status();
    assert!(next.is_some(), "the engine that reads nothing was not replaced: {ended:?}");
    assert_eq!(ended.phase, Phase::Ended);
    assert!(gone_within(first, WITHIN), "the flooding engine {first} still runs");
}

#[test]
fn the_direct_exit_the_empty_tree_and_the_next_ready_are_distinct_events() {
    let state = scratch("events");
    let seen: Arc<Mutex<Vec<Status>>> = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let listener = Arc::new(move |status: &Status| record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(status.clone()));
    let supervisor = supervise_with("orphan", &state.0, &[], UNPARKED, listener);
    let next = running(&supervisor);
    supervisor.shutdown();
    let first = recorded(&state.0, "orphaning");
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let orphaning = seen
        .iter()
        .find(|status| status.engine == Some(first))
        .unwrap_or_else(|| panic!("no engine {first}: {seen:?}"))
        .spawns;
    let at = |found: &dyn Fn(&Status) -> bool| seen.iter().position(found).unwrap_or_else(|| panic!("an event is missing: {seen:?}"));
    let exited = at(&|status| status.engine.is_none() && status.retiring == Some(first));
    let emptied = at(&|status| status.spawns == orphaning && status.engine.is_none() && status.retiring.is_none() && status.phase == Phase::Restarting);
    let ready = at(&|status| status.phase == Phase::Running && status.spawns == next.spawns);
    assert!(exited < emptied && emptied < ready, "{seen:?}");
    assert_ne!(next.engine, Some(first));
}

#[test]
fn a_restart_during_a_pause_starts_no_engine_until_the_pause_ends() {
    let state = scratch("pause");
    let supervisor = supervise("normal", &state.0, &[]);
    let deadline = Instant::now() + WITHIN;
    let paused = loop {
        running(&supervisor);
        if let Ok(paused) = supervisor.pause() {
            break paused;
        }
        assert!(Instant::now() < deadline, "no engine acknowledges the stop: {:?}", supervisor.status());
    };
    let at_pause = supervisor.status();
    assert_eq!((at_pause.phase, at_pause.engine), (Phase::Paused, None));
    supervisor.restart();
    let refused = supervisor
        .wait_until(WITHIN, |status| status.refused_restarts == 1)
        .expect("the restart is refused");
    assert_eq!((refused.phase, refused.engine, refused.spawns), (Phase::Paused, None, at_pause.spawns));
    assert!(supervisor.pause().is_err(), "a second pause is acknowledged during the first");
    let held = supervisor.status();
    assert_eq!((held.phase, held.engine, held.spawns), (Phase::Paused, None, at_pause.spawns));
    drop(paused);
    running(&supervisor);
    supervisor.shutdown();
}

#[test]
fn an_engine_that_closes_stdout_and_lives_on_is_ended_and_restart_and_shutdown_still_answer() {
    let state = scratch("mute");
    let supervisor = supervise("mute", &state.0, &[]);
    let mute = running(&supervisor);
    let first = mute.engine.expect("an engine pid");
    supervisor.restart();
    let next = supervisor.wait_until(WITHIN, |status| status.spawns > mute.spawns && status.engine.is_some());
    supervisor.shutdown();
    let ended = supervisor.status();
    assert!(next.is_some(), "no next engine after the restart: {ended:?}");
    assert_eq!((ended.phase, ended.engine), (Phase::Ended, None));
    assert!(gone_within(first, WITHIN), "the first engine {first} still runs");
}

#[test]
fn an_engine_that_exits_at_once_leaves_no_child_alive_when_the_next_one_is_ready() {
    let state = scratch("orphan");
    let grandchild_file = state.0.join("grandchild");
    let seen: Arc<Mutex<Option<bool>>> = Arc::new(Mutex::new(None));
    let record = seen.clone();
    let listener = Arc::new(move |status: &Status| {
        if status.phase == Phase::Running
            && let Ok(text) = std::fs::read_to_string(&grandchild_file)
            && let Ok(pid) = text.trim().parse()
        {
            record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get_or_insert(alive(pid));
        }
    });
    let supervisor = supervise_with("orphan", &state.0, &[], TIMING, listener);
    running(&supervisor);
    let grandchild = recorded(&state.0, "grandchild");
    supervisor.shutdown();
    let alive_at_ready = *seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    assert_eq!(
        alive_at_ready,
        Some(false),
        "the child {grandchild} of the first engine ran when the second was ready"
    );
}

#[cfg(unix)]
#[test]
fn a_pause_whose_tree_does_not_end_is_refused_and_no_engine_replaces_it_until_the_tree_ends() {
    let state = scratch("keeper-pause");
    let supervisor = supervise("normal", &state.0, &[]);
    let ready = running(&supervisor);
    let (keeper, _) = keep(&state.0, &ready);
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    let held = supervisor.status();
    assert_eq!((held.engine, held.retiring.is_some(), held.failed_stops), (None, true, ready.failed_stops + 1));
    supervisor.restart();
    assert!(
        supervisor
            .wait_until(Duration::from_millis(1500), |status| status.spawns > ready.spawns)
            .is_none(),
        "a replacement started while the tree held a member: {:?}",
        supervisor.status()
    );
    drop(keeper);
    let after = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running && status.spawns > ready.spawns)
        .unwrap_or_else(|| panic!("no engine runs after the tree ended: {:?}", supervisor.status()));
    assert_eq!((after.retiring, after.failed_stops), (None, held.failed_stops));
    supervisor.shutdown();
}

#[cfg(unix)]
#[test]
fn a_restart_withdraws_the_endpoint_at_the_direct_exit_and_starts_the_next_engine_after_the_tree_ends() {
    let state = scratch("keeper-restart");
    let seen: Arc<Mutex<Vec<Status>>> = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let listener = Arc::new(move |status: &Status| record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(status.clone()));
    let supervisor = supervise_with("normal", &state.0, &[], UNPARKED, listener);
    let kept = running(&supervisor);
    let first = kept.engine.expect("an engine pid");
    let (keeper, _) = keep(&state.0, &kept);
    supervisor.restart();
    let failed = supervisor
        .wait_until(WITHIN, |status| status.failed_stops > kept.failed_stops)
        .unwrap_or_else(|| panic!("the held tree did not fail the stop: {:?}", supervisor.status()));
    assert_eq!(
        (failed.retiring, failed.spawns, failed.failed_stops),
        (Some(first), kept.spawns, kept.failed_stops + 1)
    );
    drop(keeper);
    running(&supervisor);
    supervisor.shutdown();
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let at = |found: &dyn Fn(&Status) -> bool| seen.iter().position(found).unwrap_or_else(|| panic!("an event is missing: {seen:?}"));
    let direct = at(&|status| status.retiring == Some(first) && status.engine.is_none() && status.failed_stops == kept.failed_stops);
    assert_eq!((&seen[direct].endpoint, seen[direct].spawns), (&None, kept.spawns));
    let emptied =
        at(&|status| status.spawns == kept.spawns && status.failed_stops == failed.failed_stops && status.retiring.is_none() && status.engine.is_none());
    let ready = at(&|status| status.phase == Phase::Running && status.spawns > kept.spawns);
    assert!(direct < emptied && emptied < ready, "{seen:?}");
}

#[cfg(unix)]
#[test]
fn a_pause_asked_while_the_tree_retires_is_answered_when_the_tree_ends() {
    let state = scratch("keeper-deferred");
    let supervisor = supervise("normal", &state.0, &[]);
    let ready = running(&supervisor);
    let (keeper, _) = keep(&state.0, &ready);
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    let asking = supervisor.clone();
    let asks = Arc::new(Barrier::new(2));
    let ask = asks.clone();
    let second = std::thread::spawn(move || {
        ask.wait();
        let asked = Instant::now();
        let answer = asking.pause().map(|paused| {
            let held = asking.status();
            drop(paused);
            (held.phase, held.engine, held.spawns)
        });
        (answer, asked.elapsed(), asking.status())
    });
    asks.wait();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!((supervisor.status().spawns, second.is_finished()), (ready.spawns, false));
    drop(keeper);
    let (answer, waited, after) = second.join().expect("the second pause answers");
    assert_eq!(answer, Ok((Phase::Paused, None, ready.spawns)), "after {waited:?}: {after:?}");
    let resumed = running(&supervisor);
    assert!(resumed.spawns > ready.spawns, "{resumed:?}");
    supervisor.shutdown();
}

#[cfg(unix)]
#[test]
fn a_shutdown_asked_while_the_tree_retires_starts_no_engine_after_the_tree_ends() {
    let state = scratch("keeper-quit");
    let supervisor = supervise("normal", &state.0, &[]);
    let ready = running(&supervisor);
    let (keeper, member) = keep(&state.0, &ready);
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    assert!(matches!(supervisor.shutdown(), Retirement::NotRetired(Some(_))));
    drop(keeper);
    assert!(gone_within(member, WITHIN), "the member {member} still runs");
    assert!(
        supervisor
            .wait_until(Duration::from_millis(1500), |status| status.spawns > ready.spawns)
            .is_none(),
        "an engine started after the shutdown: {:?}",
        supervisor.status()
    );
    assert_eq!(supervisor.status().phase, Phase::Ended);
}

#[cfg(unix)]
#[test]
fn a_pause_whose_caller_gave_up_leaves_no_pause_behind_when_the_tree_ends() {
    let state = scratch("keeper-abandoned");
    let supervisor = supervise("normal", &state.0, &[]);
    let ready = running(&supervisor);
    let (keeper, _) = keep(&state.0, &ready);
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    assert_eq!(supervisor.status().spawns, ready.spawns);
    drop(keeper);
    let after = running(&supervisor);
    assert_eq!((after.spawns > ready.spawns, after.retiring), (true, None), "{after:?}");
    supervisor.shutdown();
}

#[cfg(unix)]
#[test]
fn a_tree_that_does_not_end_is_counted_and_shutdown_still_answers() {
    let state = scratch("keeper-shutdown");
    let supervisor = supervise("normal", &state.0, &[]);
    let ready = running(&supervisor);
    let _keeper = keep(&state.0, &ready);
    assert!(matches!(supervisor.shutdown(), Retirement::NotRetired(Some(_))));
    let ended = supervisor.status();
    assert_eq!((ended.phase, ended.engine, ended.failed_stops), (Phase::Ended, None, ready.failed_stops + 1));
}

#[cfg(unix)]
#[test]
fn an_engine_that_leaves_its_process_group_is_still_ended_and_shutdown_answers() {
    let state = scratch("wanderer");
    let supervisor = supervise("wanderer", &state.0, &[]);
    let engine = running(&supervisor).engine.expect("an engine pid");
    supervisor.shutdown();
    assert_eq!(
        supervisor.status().phase,
        Phase::Ended,
        "the worker did not answer the shutdown, engine {engine}"
    );
    assert!(gone_within(engine, WITHIN), "the engine {engine} still runs");
}

#[test]
fn every_status_a_listener_receives_says_running_exactly_when_the_engine_has_an_endpoint() {
    let state = scratch("statuses");
    let seen: Arc<Mutex<Vec<Status>>> = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let listener = Arc::new(move |status: &Status| record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(status.clone()));
    let supervisor = supervise_with("normal", &state.0, &[], UNPARKED, listener);
    let ready_after = |earlier: &Status| {
        supervisor
            .wait_until(WITHIN, |status| {
                status.phase == Phase::Running && status.endpoint.is_some() && status.spawns > earlier.spawns
            })
            .unwrap_or_else(|| panic!("no engine after {earlier:?} is ready: {:?}", supervisor.status()))
    };
    let first = running(&supervisor);
    supervisor.restart();
    let restarted = ready_after(&first);
    drop(supervisor.pause().expect("the engine acknowledges the stop"));
    let resumed = ready_after(&restarted);
    std::fs::write(state.0.join("crash"), "").expect("the crash mark");
    ready_after(&resumed);
    supervisor.shutdown();
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let closed = |engine: &Status, phase: Phase| {
        seen.iter()
            .rfind(|status| status.spawns == engine.spawns && status.phase == phase && status.engine.is_none() && status.retiring.is_none())
            .unwrap_or_else(|| panic!("engine {} never closed as {phase:?}: {seen:?}", engine.spawns))
            .crashes
    };
    assert_eq!(closed(&first, Phase::Restarting), 0, "the restart counts a crash");
    assert_eq!(closed(&restarted, Phase::Paused), restarted.crashes, "the pause counts a crash");
    assert_eq!(closed(&resumed, Phase::Restarting), resumed.crashes + 1, "the crash is not counted");
    for status in seen.iter() {
        assert_eq!(status.phase == Phase::Running, status.endpoint.is_some(), "{status:?}");
    }
    let phases: Vec<Phase> = seen.iter().map(|status| status.phase).collect();
    for phase in [Phase::Restarting, Phase::Paused, Phase::Ended] {
        assert!(phases.contains(&phase), "no {phase:?} in {phases:?}");
    }
}

#[test]
fn a_tree_dropped_without_its_end_leaves_no_fixture_process() {
    let state = scratch("dropped");
    let mut command = Command::new(env!("CARGO_BIN_EXE_fixture-engine"));
    command.arg("family").arg(&state.0).stdin(Stdio::piped()).stdout(Stdio::null());
    let tree = Tree::spawn(&mut command).expect("the fixture starts");
    let engine = tree.id();
    let grandchild = recorded(&state.0, "grandchild");
    drop(tree);
    assert_eq!((alive(engine), alive(grandchild)), (false, false), "engine {engine}, its child {grandchild}");
}

#[test]
fn a_restart_for_a_stopped_engine_is_admitted_once_per_stop() {
    let state = scratch("episode");
    std::fs::write(state.0.join("burst"), "").expect("the burst mark");
    let supervisor = supervise_with("burst", &state.0, &[], TIMING, Arc::new(|_: &Status| {}));
    let stopped = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped)
        .expect("the burst parks the engine");
    assert_eq!((stopped.stops, stopped.spawns), (1, TIMING.burst_limit));
    std::fs::remove_file(state.0.join("burst")).expect("the burst mark goes");
    let requests = [supervisor.clone(), supervisor.clone()].map(|supervisor| {
        let stopped = stopped.clone();
        std::thread::spawn(move || restart_when_held(&supervisor, &stopped))
    });
    let mut answers = requests.map(|request| request.join().expect("the request returns"));
    answers.sort_by_key(Result::is_err);
    assert_eq!(answers, [Ok(()), Err(RestartRefused::NotStopped)]);
    let replaced = running(&supervisor);
    assert_eq!((replaced.spawns - stopped.spawns - 1, replaced.stops), (replaced.crashes, 1));
    assert_eq!(supervisor.restart_stopped(1), Err(RestartRefused::NotStopped));
    assert!(matches!(supervisor.shutdown(), Retirement::Retired(Some(_))));
}

#[test]
fn an_admitted_restart_whose_engine_cannot_start_publishes_starting_and_a_new_stop() {
    let phases = Arc::new(Mutex::new(Vec::new()));
    let record = phases.clone();
    let engine = Engine {
        program: PathBuf::from("/nonexistent/ownmcp-engine"),
        args: Vec::new(),
        envs: Vec::new(),
        log: None,
    };
    let listener = Arc::new(move |status: &Status| {
        record
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push((status.phase, status.stops))
    });
    let supervisor = Supervisor::start(engine, TIMING, Arc::new(Off), listener).expect("the supervisor starts");
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped && status.stops == 1)
        .expect("the failed spawn stops the engine");
    assert_eq!(supervisor.restart_stopped(1), Ok(()));
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped && status.stops == 2)
        .expect("the second failed spawn is a new stop");
    let seen = phases.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
    let starting = seen.iter().position(|&(phase, stops)| phase == Phase::Starting && stops == 1);
    assert!(starting.is_some(), "no Starting between the stops: {seen:?}");
    assert_eq!(supervisor.restart_stopped(1), Err(RestartRefused::NotStopped));
    assert_eq!(supervisor.restart_stopped(2), Ok(()));
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped && status.stops == 3)
        .expect("the restart for the new stop is admitted");
    assert_eq!(supervisor.shutdown(), Retirement::Retired(None));
}

#[cfg(unix)]
#[test]
fn a_stop_whose_tree_still_retires_counts_once_and_admits_a_restart_only_after_the_tree_ends() {
    let state = scratch("keeper-stop");
    let timing = Timing { burst_limit: 1, ..TIMING };
    let supervisor = supervise_with("normal", &state.0, &[], timing, Arc::new(|_: &Status| {}));
    let ready = running_past_late_starts(&supervisor);
    let (keeper, _) = keep(&state.0, &ready);
    std::fs::write(state.0.join("crash"), "").expect("the crash mark");
    let stop = ready.stops + 1;
    let stopped = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped && status.retiring.is_some())
        .expect("the crash stops the engine while its tree still runs");
    assert_eq!(stopped.stops, stop);
    assert_eq!(supervisor.restart_stopped(stop), Err(RestartRefused::NotStopped));
    drop(keeper);
    let retired = supervisor.wait_until(WITHIN, |status| status.retiring.is_none()).expect("the tree ends");
    assert_eq!((retired.phase, retired.stops), (Phase::Stopped, stop));
    assert_eq!(restart_when_held(&supervisor, &retired), Ok(()));
    running_past_late_starts(&supervisor);
    supervisor.shutdown();
}

#[test]
fn a_restart_for_a_running_or_paused_engine_is_refused() {
    let state = scratch("refused");
    let seen: Arc<Mutex<Vec<Status>>> = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let listener = Arc::new(move |status: &Status| record.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(status.clone()));
    let patient = Timing {
        ready_within: WITHIN,
        ping_every: Duration::from_secs(1),
        hang_after: WITHIN,
        stop_within: Duration::from_secs(10),
        ..UNPARKED
    };
    let supervisor = supervise_with("normal", &state.0, &[], patient, listener);
    let ready = running(&supervisor);
    let log = || seen.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
    let deadline = Instant::now() + WITHIN;
    let anchor = loop {
        if let Some(anchor) = log().iter().rposition(|status| status.phase == Phase::Running && status.engine == ready.engine) {
            break anchor;
        }
        assert!(Instant::now() < deadline, "no Running status of the ready engine was recorded");
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(supervisor.restart_stopped(0), Err(RestartRefused::NotStopped));
    let paused = supervisor.pause().expect("the engine acknowledges the stop");
    let after: Vec<(Phase, Option<u32>, Option<u32>)> = log()[anchor + 1..]
        .iter()
        .map(|status| (status.phase, status.engine, status.retiring))
        .collect();
    assert_eq!(
        after.get(..2),
        Some(&[(Phase::Restarting, None, ready.engine), (Phase::Paused, None, None)][..]),
        "the refused restart ended the running engine: {after:?}"
    );
    let spawns = supervisor.status().spawns;
    assert_eq!(supervisor.restart_stopped(0), Err(RestartRefused::NotStopped));
    let held = supervisor.status();
    assert_eq!((held.phase, held.engine, held.spawns), (Phase::Paused, None, spawns));
    drop(paused);
    running(&supervisor);
    assert!(matches!(supervisor.shutdown(), Retirement::Retired(Some(_))));
}

const LOG_BYTES: usize = 5_000_000;

const PATIENT: Timing = Timing {
    ready_within: WITHIN,
    hang_after: WITHIN,
    stop_within: WITHIN,
    ..UNPARKED
};

fn supervise_with_log(mode: &str, state: &Path) -> Supervisor {
    supervise_logged(mode, state, &[], PATIENT, Arc::new(|_: &Status| {}), Some(state.join("engine.log")))
}

fn text(state: &Path, name: &str) -> String {
    String::from_utf8(std::fs::read(state.join(name)).unwrap_or_default()).expect("a log in UTF-8")
}

fn logs(state: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(state)
        .expect("the scratch directory")
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| name.contains("log"))
        .collect();
    names.sort();
    names
}

fn over_the_limit(last: &str) -> String {
    format!("{}{last}\n", "an old line\n".repeat(LOG_BYTES / 12 + 1))
}

#[test]
fn a_log_over_the_limit_moves_at_the_next_start_and_replaces_the_older_one() {
    let state = scratch("log-moves");
    for last in ["the end of the first", "the end of the second"] {
        std::fs::write(state.0.join("engine.log"), over_the_limit(last)).expect("a log over the limit");
        let supervisor = supervise_with_log("normal", &state.0);
        running(&supervisor);
        supervisor.shutdown();
        let old = text(&state.0, "engine.old.log");
        assert!(
            old.ends_with(&format!("an old line\n{last}\n")),
            "the older log ends with {:?}",
            &old[old.len().saturating_sub(60)..]
        );
        assert_eq!(old.len(), LOG_BYTES);
        assert_eq!(text(&state.0, "engine.log").lines().collect::<Vec<_>>(), ["the fixture starts"]);
        assert_eq!(logs(&state.0), ["engine.log", "engine.old.log"]);
    }
}

#[test]
fn a_log_under_the_limit_stays_and_grows() {
    let state = scratch("log-stays");
    std::fs::write(state.0.join("engine.log"), "an old line\n").expect("a log under the limit");
    let supervisor = supervise_with_log("normal", &state.0);
    running(&supervisor);
    supervisor.shutdown();
    assert_eq!(text(&state.0, "engine.log").lines().collect::<Vec<_>>(), ["an old line", "the fixture starts"]);
    assert_eq!(logs(&state.0), ["engine.log"]);
}

fn gaps(log: &str) -> usize {
    let numbers: Vec<u64> = log
        .lines()
        .filter_map(|line| line.strip_prefix("line ").filter(|number| number.len() == 90)?.parse().ok())
        .collect();
    assert!(!numbers.is_empty(), "the log has no numbered line");
    numbers.windows(2).filter(|pair| pair[1] != pair[0] + 1).count()
}

#[test]
fn a_running_engine_writes_on_while_its_log_is_cut() {
    let state = scratch("log-cut");
    let supervisor = supervise_with_log("chatter", &state.0);
    let engine = running(&supervisor).engine;
    let (log, deadline) = (state.0.join("engine.log"), Instant::now() + WITHIN);
    let (mut cuts, mut before) = (0, 0);
    while cuts < 3 || before == 0 {
        let bytes = log.metadata().map_or(0, |metadata| metadata.len());
        cuts += u32::from(bytes < before);
        before = bytes;
        assert!(
            Instant::now() < deadline,
            "the log was cut {cuts} times within {WITHIN:?} and has {bytes} bytes"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
    let status = supervisor.status();
    let retired = supervisor.shutdown();
    let (new, old) = (text(&state.0, "engine.log"), text(&state.0, "engine.old.log"));
    assert_eq!((status.phase, status.engine, status.spawns), (Phase::Running, engine, 1));
    assert_eq!(retired, Retirement::Retired(engine));
    assert!(!new.contains('\0') && !old.contains('\0'), "a cut left zeros in a log");
    assert!(new.lines().last() == Some("the fixture ends"), "the log ends with {:?}", new.lines().last());
    assert_eq!((gaps(&new), gaps(&old)), (0, 0));
    assert_eq!((logs(&state.0), old.len()), (vec!["engine.log".into(), "engine.old.log".into()], LOG_BYTES));
}

#[cfg(unix)]
fn refused(old: &Path) -> std::fs::Metadata {
    std::fs::create_dir(old)
        .and_then(|()| old.metadata())
        .expect("a folder in the place of the older log")
}

#[cfg(windows)]
fn refused(old: &Path) -> std::fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::File::options()
        .create_new(true)
        .write(true)
        .share_mode(0)
        .open(old)
        .expect("a held older log")
}

#[test]
fn a_log_whose_copy_is_refused_is_cut_all_the_same_and_the_engine_answers() {
    let state = scratch("log-refused");
    let _refused = refused(&state.0.join("engine.old.log"));
    std::fs::write(state.0.join("engine.log"), over_the_limit("the end")).expect("a log over the limit");
    let supervisor = supervise_with_log("normal", &state.0);
    let engine = running(&supervisor).engine;
    assert_eq!(supervisor.shutdown(), Retirement::Retired(engine));
    assert_eq!(text(&state.0, "engine.log").lines().collect::<Vec<_>>(), ["the fixture starts"]);
}

#[test]
fn an_engine_whose_log_cannot_be_opened_starts_all_the_same() {
    let state = scratch("log-folder");
    std::fs::create_dir(state.0.join("engine.log")).expect("a folder in the place of the log");
    let supervisor = supervise_with_log("normal", &state.0);
    running(&supervisor);
    supervisor.shutdown();
}
