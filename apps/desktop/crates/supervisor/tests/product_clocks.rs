use ownmcp_control::Autostart;
use ownmcp_supervisor::{Engine, Phase, Status, StopNotAcknowledged, Supervisor, Timing};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SLACK: Duration = Duration::from_millis(400);
const STALLED_SPAWN: Duration = Duration::from_millis(900);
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

fn supervise(mode: &str, name: &str) -> (Supervisor, Seen, Scratch, Instant) {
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
    let started = Instant::now();
    let supervisor = Supervisor::start(engine, Timing::PRODUCT, Arc::new(Off), listener).expect("the supervisor starts");
    (supervisor, seen, state, started)
}

fn first(seen: &Seen, what: &str, found: impl Fn(&Status) -> bool) -> Instant {
    let seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    seen.iter()
        .find(|(_, status)| found(status))
        .map(|(at, _)| *at)
        .unwrap_or_else(|| panic!("no status shows {what}: {seen:?}"))
}

fn assert_between(seen: &Seen, what: &str, longest: Duration, shortest: Duration, expected: Duration) {
    assert!(
        longest >= expected && shortest <= expected + SLACK,
        "{what} took {shortest:?} to {longest:?}, outside {expected:?} to {:?}: {:?}",
        expected + SLACK,
        seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    );
}

#[test]
fn the_product_timing_carries_the_plan_values() {
    let timing = Timing::PRODUCT;
    assert_eq!(
        (timing.ready_within, timing.ping_every, timing.hang_after, timing.restart_delay),
        (
            Duration::from_secs(5),
            Duration::from_secs(1),
            Duration::from_secs(15),
            Duration::from_millis(500)
        )
    );
    assert_eq!(
        (timing.burst_limit, timing.burst_window, timing.stop_within),
        (5, Duration::from_secs(60), Duration::from_secs(10))
    );
}

#[test]
fn an_engine_without_ready_is_ended_after_five_seconds_and_the_next_starts_half_a_second_later() {
    let (supervisor, seen, _state, started) = supervise("unready", "startup");
    supervisor
        .wait_until(WITHIN, |status| status.spawns == 2 && status.engine.is_some())
        .unwrap_or_else(|| panic!("the unready engine was not replaced: {:?}", supervisor.status()));
    supervisor.shutdown();
    let spawned = first(&seen, "the first engine", |status| status.spawns == 1 && status.engine.is_some());
    let ended = first(&seen, "the first crash", |status| status.crashes == 1);
    let replaced = first(&seen, "the second engine", |status| status.spawns == 2 && status.engine.is_some());
    assert_between(&seen, "the startup deadline", ended - started, ended - spawned, Duration::from_secs(5));
    assert_between(&seen, "the restart delay", replaced - ended, replaced - ended, Duration::from_millis(500));
}

#[test]
fn a_crashing_engine_is_parked_at_the_fifth_crash_with_half_a_second_before_each_restart() {
    let (supervisor, seen, _state, _) = supervise("crash", "burst");
    let parked = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped)
        .unwrap_or_else(|| panic!("the crashing engine was not parked: {:?}", supervisor.status()));
    supervisor.shutdown();
    assert_eq!((parked.spawns, parked.crashes), (5, 5));
    let delay = Duration::from_millis(500);
    let gaps: Vec<Duration> = (1..5)
        .map(|crash| first(&seen, "the next engine", |status| status.spawns == crash + 1) - first(&seen, "a crash", |status| status.crashes == crash))
        .collect();
    let fastest = *gaps.iter().min().expect("four restarts");
    let slowest = *gaps.iter().max().expect("four restarts");
    assert_between(&seen, "the fastest restart delay", fastest, fastest, delay);
    assert!(
        slowest <= delay + STALLED_SPAWN,
        "the slowest restart delay took {slowest:?}, over {:?}: {gaps:?}",
        delay + STALLED_SPAWN
    );
}

#[test]
fn a_stop_the_engine_does_not_acknowledge_is_refused_after_ten_seconds() {
    let (supervisor, seen, _state, _) = supervise("deaf", "stop");
    supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Running)
        .unwrap_or_else(|| panic!("the engine does not run: {:?}", supervisor.status()));
    let asked = Instant::now();
    let paused = supervisor.pause();
    let refused = asked.elapsed();
    let failed_stops = supervisor.status().failed_stops;
    supervisor.shutdown();
    assert!(matches!(paused, Err(StopNotAcknowledged)));
    assert_eq!(failed_stops, 1);
    assert_between(&seen, "the stop budget", refused, refused, Duration::from_secs(10));
}
