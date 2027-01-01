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

type Seen = Arc<Mutex<Vec<(Instant, Status)>>>;

const TENTH: Timing = Timing {
    ready_within: Timing::PRODUCT.ready_within.checked_div(10).expect("a tenth"),
    ping_every: Timing::PRODUCT.ping_every.checked_div(10).expect("a tenth"),
    hang_after: Timing::PRODUCT.hang_after.checked_div(10).expect("a tenth"),
    restart_delay: Timing::PRODUCT.restart_delay.checked_div(10).expect("a tenth"),
    burst_limit: Timing::PRODUCT.burst_limit,
    burst_window: Timing::PRODUCT.burst_window.checked_div(10).expect("a tenth"),
    stop_within: Timing::PRODUCT.stop_within.checked_div(10).expect("a tenth"),
};

fn supervise(mode: &str, name: &str, timing: Timing) -> (Supervisor, Seen, Scratch, Instant) {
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
    let supervisor = Supervisor::start(engine, timing, Arc::new(Off), listener).expect("the supervisor starts");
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

fn assert_restart_delays(seen: &Seen, restarts: u32, delay: Duration) {
    let gaps: Vec<Duration> = (1..=restarts)
        .map(|crash| first(seen, "the next engine", |status| status.spawns == crash + 1) - first(seen, "a crash", |status| status.crashes == crash))
        .collect();
    let fastest = *gaps.iter().min().expect("a restart");
    let slowest = *gaps.iter().max().expect("a restart");
    assert_between(seen, "the fastest restart delay", fastest, fastest, delay);
    assert!(
        slowest <= delay + STALLED_SPAWN,
        "the slowest restart delay took {slowest:?}, over {:?}: {gaps:?}",
        delay + STALLED_SPAWN
    );
}

#[test]
fn the_product_timing_carries_the_plan_values() {
    let timing = Timing::PRODUCT;
    assert_eq!(
        (timing.ready_within, timing.ping_every, timing.hang_after, timing.restart_delay),
        (
            Duration::from_secs(20),
            Duration::from_secs(1),
            Duration::from_secs(15),
            Duration::from_millis(500)
        )
    );
    assert_eq!(
        (timing.burst_limit, timing.burst_window, timing.stop_within),
        (5, Duration::from_secs(120), Duration::from_secs(20))
    );
}

#[test]
fn at_a_tenth_of_the_product_clocks_an_engine_without_ready_is_ended_after_two_seconds_and_parked_at_the_fifth_start() {
    let (supervisor, seen, _state, started) = supervise("unready", "startup", TENTH);
    let parked = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped)
        .unwrap_or_else(|| panic!("the unready engine was not parked: {:?}", supervisor.status()));
    supervisor.shutdown();
    let spawned = first(&seen, "the first engine", |status| status.spawns == 1 && status.engine.is_some());
    let ended = first(&seen, "the first crash", |status| status.crashes == 1);
    assert_between(&seen, "the startup deadline", ended - started, ended - spawned, Duration::from_secs(2));
    assert_eq!((parked.spawns, parked.crashes), (5, 5));
    assert_restart_delays(&seen, 4, Duration::from_millis(50));
}

#[test]
fn at_a_tenth_of_the_product_clocks_an_engine_that_is_ready_after_one_second_runs() {
    let (supervisor, _seen, _state, started) = supervise("slow", "slow", TENTH);
    let ready = supervisor.wait_until(WITHIN, |status| status.phase == Phase::Running);
    let waited = started.elapsed();
    let status = supervisor.status();
    supervisor.shutdown();
    assert!(ready.is_some(), "the slow engine does not run: {status:?}");
    assert!(waited >= Duration::from_secs(1), "the slow engine was ready after {waited:?}");
}

#[test]
fn a_crashing_engine_is_parked_at_the_fifth_crash_with_half_a_second_before_each_restart() {
    let (supervisor, seen, _state, _) = supervise("crash", "burst", Timing::PRODUCT);
    let parked = supervisor
        .wait_until(WITHIN, |status| status.phase == Phase::Stopped)
        .unwrap_or_else(|| panic!("the crashing engine was not parked: {:?}", supervisor.status()));
    supervisor.shutdown();
    assert_eq!((parked.spawns, parked.crashes), (5, 5));
    assert_restart_delays(&seen, 4, Duration::from_millis(500));
}

#[test]
fn at_a_tenth_of_the_product_clocks_a_stop_the_engine_does_not_acknowledge_is_refused_after_two_seconds() {
    let (supervisor, seen, _state, _) = supervise("deaf", "stop", TENTH);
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
    assert_between(&seen, "the stop budget", refused, refused, Duration::from_secs(2));
}
