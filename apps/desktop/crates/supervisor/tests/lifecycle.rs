use ownmcp_control::Autostart;
use ownmcp_supervisor::{Engine, Phase, Status, StopNotAcknowledged, Supervisor, Timing, Tree};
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
    supervise_with(mode, state, envs, TIMING, Arc::new(|_: &Status| {}))
}

fn supervise_with(mode: &str, state: &Path, envs: &[(&str, &str)], timing: Timing, listener: Arc<dyn Fn(&Status) + Send + Sync>) -> Supervisor {
    let engine = Engine {
        program: PathBuf::from(env!("CARGO_BIN_EXE_fixture-engine")),
        args: vec![mode.into(), state.into()],
        envs: envs.iter().map(|(key, value)| ((*key).into(), (*value).into())).collect(),
        log: None,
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
struct Kept(u32);

#[cfg(unix)]
impl Drop for Kept {
    fn drop(&mut self) {
        let _ = Command::new("kill").args(["-9", &self.0.to_string()]).status();
    }
}

fn running(supervisor: &Supervisor) -> Status {
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running && status.endpoint.is_some())
        .unwrap_or_else(|| panic!("the engine is not ready: {:?}", supervisor.status()))
}

#[test]
fn a_started_engine_reports_its_endpoint() {
    let state = scratch("ready");
    let supervisor = supervise("normal", &state.0, &[]);
    let ready = running(&supervisor);
    assert_eq!(ready.endpoint, Some(state.0.join("engine.sock").display().to_string()));
    supervisor.shutdown();
}

#[test]
fn the_engine_starts_without_the_variables_that_open_the_bun_runtime() {
    let state = scratch("env");
    let supervisor = supervise(
        "normal",
        &state.0,
        &[("BUN_BE_BUN", "1"), ("BUN_OPTIONS", "--preload ./pre.ts"), ("OWNMCP_FIXTURE_MARK", "kept")],
    );
    let pid = running(&supervisor).engine.expect("an engine pid");
    let recorded = std::fs::read_to_string(state.0.join(format!("spawn-{pid}"))).expect("the engine recorded its environment");
    supervisor.shutdown();
    assert_eq!(recorded, "BUN_BE_BUN=<unset>\nBUN_OPTIONS=<unset>\nOWNMCP_FIXTURE_MARK=kept");
}

#[test]
fn a_crashing_engine_restarts_up_to_the_burst_limit_then_stays_stopped_until_a_restart() {
    let state = scratch("burst");
    let supervisor = supervise("crash", &state.0, &[]);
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
    let first = running(&supervisor).engine.expect("an engine pid");
    let second = supervisor
        .wait_until(WITHIN, |status| status.spawns == 2 && status.engine.is_some())
        .expect("a second engine starts");
    assert_ne!(second.engine, Some(first));
    assert!(gone_within(first, WITHIN), "the silent engine {first} still runs");
    supervisor.shutdown();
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
    let supervisor = supervise_with("deaf", &state.0, &[], UNPARKED, Arc::new(|_: &Status| {}));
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
        ..TIMING
    };
    let supervisor = supervise_with("unready", &state.0, &[], timing, listener);
    let first = supervisor
        .wait_until(WITHIN, |status| status.engine.is_some())
        .and_then(|status| status.engine)
        .expect("an engine starts");
    let second = supervisor
        .wait_until(WITHIN, |status| status.spawns == 2 && status.engine.is_some())
        .unwrap_or_else(|| panic!("the unready engine was not replaced: {:?}", supervisor.status()));
    supervisor.shutdown();
    assert_eq!(second.crashes, 1);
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
    let first = running(&supervisor).engine.expect("an engine pid");
    let second = supervisor.wait_until(WITHIN, |status| status.spawns == 2 && status.engine.is_some());
    supervisor.shutdown();
    assert!(second.is_some(), "the engine without input was not replaced: {:?}", supervisor.status());
    assert!(gone_within(first, WITHIN), "the engine without input {first} still runs");
}

#[test]
fn a_pause_after_the_burst_limit_resumes_into_the_stopped_engine_until_a_restart() {
    let state = scratch("burst-pause");
    let supervisor = supervise("crash", &state.0, &[]);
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
    let first = running(&supervisor).engine.expect("an engine pid");
    let second = supervisor.wait_until(WITHIN, |status| status.spawns == 2 && status.engine.is_some());
    supervisor.shutdown();
    let ended = supervisor.status();
    assert!(second.is_some(), "the engine that reads nothing was not replaced: {ended:?}");
    assert_eq!(ended.phase, Phase::Ended);
    assert!(gone_within(first, WITHIN), "the flooding engine {first} still runs");
}

#[test]
fn the_direct_exit_the_empty_tree_and_the_next_ready_are_distinct_events() {
    let state = scratch("events");
    let seen: Arc<Mutex<Vec<Status>>> = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let listener = Arc::new(move |status: &Status| record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(status.clone()));
    let supervisor = supervise_with("orphan", &state.0, &[], TIMING, listener);
    let next = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running && status.spawns == 2)
        .unwrap_or_else(|| panic!("no second engine is ready: {:?}", supervisor.status()));
    supervisor.shutdown();
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let first = seen.iter().find_map(|status| status.engine).expect("a first engine");
    let at = |found: &dyn Fn(&Status) -> bool| seen.iter().position(found).unwrap_or_else(|| panic!("an event is missing: {seen:?}"));
    let exited = at(&|status| status.engine.is_none() && status.retiring == Some(first));
    let emptied = at(&|status| status.spawns == 1 && status.engine.is_none() && status.retiring.is_none() && status.phase == Phase::Restarting);
    let ready = at(&|status| status.phase == Phase::Running && status.spawns == 2);
    assert!(exited < emptied && emptied < ready, "{seen:?}");
    assert_ne!(next.engine, Some(first));
}

#[test]
fn a_restart_during_a_pause_starts_no_engine_until_the_pause_ends() {
    let state = scratch("pause");
    let supervisor = supervise_with("normal", &state.0, &[], UNPARKED, Arc::new(|_: &Status| {}));
    running(&supervisor);
    let paused = supervisor.pause().expect("the engine acknowledges the stop");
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
    let first = running(&supervisor).engine.expect("an engine pid");
    supervisor.restart();
    let second = supervisor.wait_until(WITHIN, |status| status.spawns >= 2 && status.engine.is_some());
    supervisor.shutdown();
    let ended = supervisor.status();
    assert!(second.is_some(), "no second engine after the restart: {ended:?}");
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
    let supervisor = supervise("keeper", &state.0, &[]);
    running(&supervisor);
    let keeper = Kept(recorded(&state.0, "keeper"));
    recorded(&state.0, "member");
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    let held = supervisor.status();
    assert_eq!((held.engine, held.retiring.is_some(), held.failed_stops), (None, true, 1));
    supervisor.restart();
    assert!(
        supervisor.wait_until(Duration::from_millis(1500), |status| status.spawns == 2).is_none(),
        "a replacement started while the tree held a member: {:?}",
        supervisor.status()
    );
    drop(keeper);
    let after = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running && status.spawns == 2)
        .unwrap_or_else(|| panic!("no engine runs after the tree ended: {:?}", supervisor.status()));
    assert_eq!((after.retiring, after.failed_stops), (None, 1));
    supervisor.shutdown();
}

#[cfg(unix)]
#[test]
fn a_restart_withdraws_the_endpoint_at_the_direct_exit_and_starts_the_next_engine_after_the_tree_ends() {
    let state = scratch("keeper-restart");
    let seen: Arc<Mutex<Vec<Status>>> = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let listener = Arc::new(move |status: &Status| record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(status.clone()));
    let supervisor = supervise_with("keeper", &state.0, &[], TIMING, listener);
    let first = running(&supervisor).engine.expect("an engine pid");
    let keeper = Kept(recorded(&state.0, "keeper"));
    recorded(&state.0, "member");
    supervisor.restart();
    let exited = supervisor
        .wait_until(WITHIN, |status| {
            status.retiring == Some(first) && status.engine.is_none() && status.failed_stops == 0
        })
        .unwrap_or_else(|| panic!("no direct exit while the tree held a member: {:?}", supervisor.status()));
    assert_eq!((exited.endpoint, exited.spawns), (None, 1));
    let failed = supervisor
        .wait_until(WITHIN, |status| status.failed_stops == 1)
        .unwrap_or_else(|| panic!("the held tree did not fail the stop: {:?}", supervisor.status()));
    assert_eq!((failed.retiring, failed.spawns), (Some(first), 1));
    drop(keeper);
    running(&supervisor);
    supervisor.shutdown();
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let at = |found: &dyn Fn(&Status) -> bool| seen.iter().position(found).unwrap_or_else(|| panic!("an event is missing: {seen:?}"));
    let direct = at(&|status| status.retiring == Some(first) && status.engine.is_none() && status.failed_stops == 0);
    let emptied = at(&|status| status.spawns == 1 && status.failed_stops == 1 && status.retiring.is_none() && status.engine.is_none());
    let ready = at(&|status| status.phase == Phase::Running && status.spawns == 2);
    assert!(direct < emptied && emptied < ready, "{seen:?}");
}

#[cfg(unix)]
#[test]
fn a_pause_asked_while_the_tree_retires_is_answered_when_the_tree_ends() {
    let state = scratch("keeper-deferred");
    let supervisor = supervise("keeper", &state.0, &[]);
    running(&supervisor);
    let keeper = Kept(recorded(&state.0, "keeper"));
    recorded(&state.0, "member");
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
    assert_eq!((supervisor.status().spawns, second.is_finished()), (1, false));
    drop(keeper);
    let (answer, waited, after) = second.join().expect("the second pause answers");
    assert_eq!(answer, Ok((Phase::Paused, None, 1)), "after {waited:?}: {after:?}");
    assert_eq!(running(&supervisor).spawns, 2);
    supervisor.shutdown();
}

#[cfg(unix)]
#[test]
fn a_shutdown_asked_while_the_tree_retires_starts_no_engine_after_the_tree_ends() {
    let state = scratch("keeper-quit");
    let supervisor = supervise("keeper", &state.0, &[]);
    running(&supervisor);
    let keeper = Kept(recorded(&state.0, "keeper"));
    let member = recorded(&state.0, "member");
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    supervisor.shutdown();
    drop(keeper);
    assert!(gone_within(member, WITHIN), "the member {member} still runs");
    assert!(
        supervisor.wait_until(Duration::from_millis(1500), |status| status.spawns == 2).is_none(),
        "an engine started after the shutdown: {:?}",
        supervisor.status()
    );
    assert_eq!(supervisor.status().phase, Phase::Ended);
}

#[cfg(unix)]
#[test]
fn a_pause_whose_caller_gave_up_leaves_no_pause_behind_when_the_tree_ends() {
    let state = scratch("keeper-abandoned");
    let supervisor = supervise("keeper", &state.0, &[]);
    running(&supervisor);
    let keeper = Kept(recorded(&state.0, "keeper"));
    recorded(&state.0, "member");
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    assert!(matches!(supervisor.pause(), Err(StopNotAcknowledged)));
    assert_eq!(supervisor.status().spawns, 1);
    drop(keeper);
    let after = running(&supervisor);
    assert_eq!((after.spawns, after.retiring), (2, None));
    supervisor.shutdown();
}

#[cfg(unix)]
#[test]
fn a_tree_that_does_not_end_is_counted_and_shutdown_still_answers() {
    let state = scratch("keeper-shutdown");
    let supervisor = supervise("keeper", &state.0, &[]);
    running(&supervisor);
    let _keeper = Kept(recorded(&state.0, "keeper"));
    recorded(&state.0, "member");
    supervisor.shutdown();
    let ended = supervisor.status();
    assert_eq!((ended.phase, ended.engine, ended.failed_stops), (Phase::Ended, None, 1));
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
    let supervisor = supervise_with("normal", &state.0, &[], TIMING, listener);
    let ready = |spawns: u32, crashes: u32| {
        supervisor
            .wait_until(WITHIN, |status| {
                status.phase == Phase::Running && status.endpoint.is_some() && status.spawns == spawns && status.crashes == crashes
            })
            .unwrap_or_else(|| panic!("engine {spawns} is not ready: {:?}", supervisor.status()))
    };
    ready(1, 0);
    supervisor.restart();
    ready(2, 0);
    drop(supervisor.pause().expect("the engine acknowledges the stop"));
    ready(3, 0);
    std::fs::write(state.0.join("crash"), "").expect("the crash mark");
    ready(4, 1);
    supervisor.shutdown();
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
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
