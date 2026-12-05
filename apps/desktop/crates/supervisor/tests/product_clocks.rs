use ownmcp_control::Autostart;
use ownmcp_supervisor::{Engine, Phase, Status, StopNotAcknowledged, Supervisor, Timing};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SLACK: Duration = Duration::from_millis(900);
const WITHIN: Duration = Duration::from_secs(60);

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

type Seen = Arc<Mutex<Vec<(Instant, Status)>>>;

fn supervise(mode: &str, name: &str) -> (Supervisor, Seen, Scratch) {
    let state = Scratch(std::env::temp_dir().join(format!("ownmcp-product-{name}-{}", std::process::id())));
    std::fs::create_dir_all(&state.0).expect("a scratch directory");
    let seen: Seen = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let engine = Engine {
        program: PathBuf::from(env!("CARGO_BIN_EXE_fixture-engine")),
        args: vec![mode.into(), state.0.clone().into()],
        envs: Vec::new(),
        log: None,
    };
    let listener = Arc::new(move |status: &Status| {
        record
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push((Instant::now(), status.clone()));
    });
    let supervisor = Supervisor::start(engine, Timing::PRODUCT, Arc::new(Off), listener).expect("the supervisor starts");
    (supervisor, seen, state)
}

fn first(seen: &Seen, what: &str, found: impl Fn(&Status) -> bool) -> Instant {
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    seen.iter()
        .find(|(_, status)| found(status))
        .map(|(at, _)| *at)
        .unwrap_or_else(|| panic!("no status shows {what}: {seen:?}"))
}

fn assert_between(what: &str, elapsed: Duration, least: Duration) {
    assert!(
        elapsed >= least && elapsed <= least + SLACK,
        "{what} took {elapsed:?}, outside {least:?} to {:?}",
        least + SLACK
    );
}

#[test]
fn an_engine_without_ready_is_ended_after_five_seconds_and_the_next_starts_half_a_second_later() {
    let (supervisor, seen, _state) = supervise("unready", "startup");
    supervisor
        .wait_until(WITHIN, |status| status.spawns == 2 && status.engine.is_some())
        .unwrap_or_else(|| panic!("the unready engine was not replaced: {:?}", supervisor.status()));
    supervisor.shutdown();
    let spawned = first(&seen, "the first engine", |status| status.spawns == 1 && status.engine.is_some());
    let ended = first(&seen, "the first crash", |status| status.crashes == 1);
    let replaced = first(&seen, "the second engine", |status| status.spawns == 2 && status.engine.is_some());
    assert_between("the startup deadline", ended - spawned, Duration::from_secs(5));
    assert_between("the restart delay", replaced - ended, Duration::from_millis(500));
}

#[test]
fn a_crashing_engine_is_parked_at_the_fifth_crash_with_half_a_second_before_each_restart() {
    let (supervisor, seen, _state) = supervise("crash", "burst");
    let parked = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped)
        .unwrap_or_else(|| panic!("the crashing engine was not parked: {:?}", supervisor.status()));
    supervisor.shutdown();
    assert_eq!((parked.spawns, parked.crashes), (5, 5));
    for crash in 1..5 {
        let ended = first(&seen, "a crash", |status| status.crashes == crash);
        let replaced = first(&seen, "the next engine", |status| status.spawns == crash + 1);
        assert_between("the restart delay", replaced - ended, Duration::from_millis(500));
    }
}

#[test]
fn a_stop_the_engine_does_not_acknowledge_is_refused_after_ten_seconds() {
    let (supervisor, _seen, _state) = supervise("deaf", "stop");
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running)
        .unwrap_or_else(|| panic!("the engine does not run: {:?}", supervisor.status()));
    let asked = Instant::now();
    let paused = supervisor.pause();
    let refused = asked.elapsed();
    supervisor.shutdown();
    assert!(matches!(paused, Err(StopNotAcknowledged)));
    assert_between("the stop budget", refused, Duration::from_secs(10));
}
