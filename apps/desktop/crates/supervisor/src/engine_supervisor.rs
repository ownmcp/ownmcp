use crate::decisions::{Beat, Crashes, Heartbeat};
use crate::log;
use crate::record::{RECORD_BYTES, records};
use crate::tree::Tree;
use ownmcp_control::{Shell, answer};
use std::ffi::OsString;
use std::io::{BufReader, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SendError, Sender, SyncSender, TryRecvError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

pub const REMOVED_VARIABLES: &[&str] = if cfg!(target_os = "linux") {
    &["BUN_BE_BUN", "BUN_OPTIONS", "ICU_DATA", "DBUS_SYSTEM_BUS_ADDRESS"]
} else {
    &["BUN_BE_BUN", "BUN_OPTIONS", "ICU_DATA"]
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Starting,
    Running,
    Restarting,
    Stopped,
    Paused,
    ShuttingDown,
    Ended,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub phase: Phase,
    pub engine: Option<u32>,
    pub endpoint: Option<String>,
    pub retiring: Option<u32>,
    pub spawns: u32,
    pub crashes: u32,
    pub refused_restarts: u32,
    pub failed_stops: u32,
    pub stops: u32,
}

pub struct Engine {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub envs: Vec<(OsString, OsString)>,
    pub log: Option<PathBuf>,
}

#[derive(Clone, Copy, Debug)]
pub struct Timing {
    pub ready_within: Duration,
    pub ping_every: Duration,
    pub hang_after: Duration,
    pub restart_delay: Duration,
    pub burst_limit: u32,
    pub burst_window: Duration,
    pub stop_within: Duration,
}

impl Timing {
    pub const PRODUCT: Timing = Timing {
        ready_within: Duration::from_secs(20),
        ping_every: Duration::from_secs(1),
        hang_after: Duration::from_secs(15),
        restart_delay: Duration::from_millis(500),
        burst_limit: 5,
        burst_window: Duration::from_secs(120),
        stop_within: Duration::from_secs(20),
    };
}

#[derive(Debug, PartialEq, Eq)]
pub struct StopNotAcknowledged;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RestartRefused {
    NotStopped,
    Unanswered,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Retirement {
    Retired(Option<u32>),
    NotRetired(Option<u32>),
    Unanswered,
}

const RESTART_ADMISSION: Duration = Duration::from_secs(2);

pub type Handler = Arc<dyn Shell + Send + Sync>;

type Listener = Arc<dyn Fn(&Status) + Send + Sync>;

enum Msg {
    Line(u64, String),
    Reply(u64, String),
    Pause(Sender<Paused>),
    Resume,
    Restart,
    RestartStopped { episode: u32, deadline: Instant, reply: Sender<bool> },
    Shutdown(Sender<Retirement>),
}

struct Shared {
    status: Mutex<Status>,
    changed: Condvar,
    listener: Listener,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Status> {
        self.status.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn update(&self, change: impl FnOnce(&mut Status)) {
        let status = {
            let mut status = self.lock();
            let before = status.phase;
            change(&mut status);
            if status.phase == Phase::Stopped && before != Phase::Stopped {
                status.stops += 1;
            }
            status.clone()
        };
        self.changed.notify_all();
        (self.listener)(&status);
    }
}

#[derive(Clone)]
pub struct Supervisor {
    tx: Sender<Msg>,
    shared: Arc<Shared>,
    timing: Timing,
}

pub struct Paused {
    tx: Option<Sender<Msg>>,
}

impl Drop for Paused {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(Msg::Resume);
        }
    }
}

impl Supervisor {
    pub fn start(engine: Engine, timing: Timing, handler: Handler, listener: Listener) -> std::io::Result<Supervisor> {
        let worker = Worker::new(engine, timing, handler, listener);
        let supervisor = Supervisor {
            tx: worker.tx.clone(),
            shared: worker.shared.clone(),
            timing,
        };
        thread::Builder::new().name("engine-supervisor".into()).spawn(move || worker.run())?;
        Ok(supervisor)
    }

    pub fn status(&self) -> Status {
        self.shared.lock().clone()
    }

    pub fn wait_until(&self, within: Duration, done: impl Fn(&Status) -> bool) -> Option<Status> {
        let deadline = Instant::now() + within;
        let mut status = self.shared.lock();
        while !done(&status) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            status = self
                .shared
                .changed
                .wait_timeout(status, left)
                .map(|(guard, _)| guard)
                .unwrap_or_else(|poisoned| poisoned.into_inner().0);
        }
        Some(status.clone())
    }

    pub fn restart(&self) {
        let _ = self.tx.send(Msg::Restart);
    }

    pub fn restart_stopped(&self, episode: u32) -> Result<(), RestartRefused> {
        let (reply, answered) = mpsc::channel();
        let deadline = Instant::now() + RESTART_ADMISSION;
        self.tx
            .send(Msg::RestartStopped { episode, deadline, reply })
            .map_err(|_| RestartRefused::Unanswered)?;
        match answered.recv_timeout(RESTART_ADMISSION + ANSWER_SLACK) {
            Ok(true) => Ok(()),
            Ok(false) => Err(RestartRefused::NotStopped),
            Err(_) => Err(RestartRefused::Unanswered),
        }
    }

    pub fn pause(&self) -> Result<Paused, StopNotAcknowledged> {
        let (reply, acknowledged) = mpsc::channel();
        self.tx.send(Msg::Pause(reply)).map_err(|_| StopNotAcknowledged)?;
        acknowledged
            .recv_timeout(self.timing.stop_within + ANSWER_SLACK)
            .map_err(|_| StopNotAcknowledged)
    }

    pub fn shutdown(&self) -> Retirement {
        let (reply, done) = mpsc::channel();
        if self.tx.send(Msg::Shutdown(reply)).is_err() {
            return Retirement::Unanswered;
        }
        done.recv_timeout(self.timing.stop_within + ANSWER_SLACK).unwrap_or(Retirement::Unanswered)
    }
}

enum End {
    Exited,
    Hung,
    Requested,
    Pause(Sender<Paused>),
    Quit(Option<Sender<Retirement>>),
}

impl End {
    fn graceful(&self) -> bool {
        matches!(self, End::Requested | End::Pause(_) | End::Quit(_))
    }

    fn retiring_phase(&self) -> Phase {
        match self {
            End::Quit(_) => Phase::ShuttingDown,
            End::Exited | End::Hung | End::Requested | End::Pause(_) => Phase::Restarting,
        }
    }
}

struct Stopped {
    within_budget: bool,
    kept: Option<Tree>,
}

enum Parked {
    Spawn,
    Quit,
}

#[derive(Clone, Copy)]
enum Hold {
    Stopped,
    Delay(Instant),
    Paused { stopped: bool },
}

enum Read {
    Ready,
    Late,
    Stalled,
    Other,
}

#[derive(Default)]
struct Deferred {
    restart: bool,
    pause: Option<Sender<Paused>>,
}

struct Running {
    tree: Tree,
    input: Option<SyncSender<String>>,
    generation: u64,
    pid: u32,
    ready_by: Instant,
}

const TICK: Duration = Duration::from_millis(50);

const ANSWER_SLACK: Duration = Duration::from_secs(1);

const QUEUED_WRITES: usize = 64;

const CLEANUP_ATTEMPT: Duration = Duration::from_millis(250);

fn deliver(reply: Sender<Paused>, tx: &Sender<Msg>) -> bool {
    match reply.send(Paused { tx: Some(tx.clone()) }) {
        Ok(()) => true,
        Err(SendError(mut unsent)) => {
            unsent.tx = None;
            false
        }
    }
}

fn writer(mut stdin: ChildStdin) -> std::io::Result<SyncSender<String>> {
    let (tx, rx) = mpsc::sync_channel::<String>(QUEUED_WRITES);
    thread::Builder::new().name("engine-stdin".into()).spawn(move || {
        for line in rx {
            if stdin
                .write_all(line.as_bytes())
                .and_then(|()| stdin.write_all(b"\n"))
                .and_then(|()| stdin.flush())
                .is_err()
            {
                return;
            }
        }
    })?;
    Ok(tx)
}

struct Worker {
    engine: Engine,
    timing: Timing,
    crashes: Crashes,
    handler: Handler,
    tx: Sender<Msg>,
    rx: Receiver<Msg>,
    shared: Arc<Shared>,
    generation: u64,
}

impl Worker {
    fn new(engine: Engine, timing: Timing, handler: Handler, listener: Listener) -> Worker {
        let (tx, rx) = mpsc::channel();
        let shared = Arc::new(Shared {
            status: Mutex::new(Status {
                phase: Phase::Starting,
                engine: None,
                endpoint: None,
                retiring: None,
                spawns: 0,
                crashes: 0,
                refused_restarts: 0,
                failed_stops: 0,
                stops: 0,
            }),
            changed: Condvar::new(),
            listener,
        });
        Worker {
            engine,
            timing,
            crashes: Crashes::new(timing.burst_window, timing.burst_limit),
            handler,
            tx,
            rx,
            shared,
            generation: 0,
        }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.engine.program);
        command.args(&self.engine.args).envs(self.engine.envs.iter().map(|(key, value)| (key, value)));
        for variable in REMOVED_VARIABLES {
            command.env_remove(variable);
        }
        let stderr = self.engine.log.as_deref().map_or_else(Stdio::null, log::appended);
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(stderr);
        command
    }

    fn spawn(&mut self) -> std::io::Result<Running> {
        let ready_by = Instant::now() + self.timing.ready_within;
        let mut tree = Tree::spawn(&mut self.command())?;
        self.generation += 1;
        let generation = self.generation;
        if let Some(stdout) = tree.stdout() {
            let tx = self.tx.clone();
            thread::Builder::new().name("engine-stdout".into()).spawn(move || {
                for line in records(BufReader::new(stdout), RECORD_BYTES) {
                    if tx.send(Msg::Line(generation, line)).is_err() {
                        return;
                    }
                }
            })?;
        }
        let input = tree.stdin().map(writer).transpose()?;
        let pid = tree.id();
        self.shared.update(|status| {
            status.phase = Phase::Starting;
            status.engine = Some(pid);
            status.endpoint = None;
            status.spawns += 1;
        });
        Ok(Running {
            tree,
            input,
            generation,
            pid,
            ready_by,
        })
    }

    fn write(running: &Running, line: String) -> bool {
        running.input.as_ref().is_none_or(|input| input.try_send(line).is_ok())
    }

    fn later(&self, generation: u64) -> impl FnOnce(String) + Send + 'static {
        let tx = self.tx.clone();
        move |reply| {
            let _ = tx.send(Msg::Reply(generation, reply));
        }
    }

    fn read(&self, running: &Running, ready: bool, line: &str, heartbeat: &mut Heartbeat) -> Read {
        if line == "pong" {
            heartbeat.answer(Instant::now());
            Read::Other
        } else if let Some(endpoint) = line.strip_prefix("ready ")
            && !endpoint.is_empty()
            && !ready
        {
            if Instant::now() >= running.ready_by {
                return Read::Late;
            }
            let endpoint = endpoint.to_owned();
            self.shared.update(|status| {
                status.phase = Phase::Running;
                status.endpoint = Some(endpoint);
            });
            Read::Ready
        } else if line.starts_with('{')
            && let Some(reply) = answer(line, self.handler.as_ref(), self.later(running.generation))
            && !Self::write(running, reply)
        {
            Read::Stalled
        } else {
            Read::Other
        }
    }

    fn supervise(&self, running: &mut Running) -> End {
        let mut ready = false;
        let mut heartbeat = Heartbeat::new(self.timing.ping_every, self.timing.hang_after);
        loop {
            match self.rx.recv_timeout(TICK.min(self.timing.ping_every)) {
                Ok(Msg::Line(generation, line)) if generation == running.generation => match self.read(running, ready, &line, &mut heartbeat) {
                    Read::Ready => {
                        ready = true;
                        heartbeat.ready(Instant::now());
                    }
                    Read::Late | Read::Stalled => return End::Hung,
                    Read::Other => {}
                },
                Ok(Msg::Reply(generation, reply)) if generation == running.generation => {
                    if !Self::write(running, reply) {
                        return End::Hung;
                    }
                }
                Ok(Msg::Pause(reply)) => return End::Pause(reply),
                Ok(Msg::Restart) => return End::Requested,
                Ok(Msg::RestartStopped { reply, .. }) => {
                    let _ = reply.send(false);
                }
                Ok(Msg::Shutdown(reply)) => {
                    self.shared.update(|status| {
                        status.phase = Phase::ShuttingDown;
                        status.endpoint = None;
                    });
                    return End::Quit(Some(reply));
                }
                Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return End::Quit(None),
            }
            if running.tree.exited() {
                return End::Exited;
            }
            let now = Instant::now();
            if !ready && now >= running.ready_by {
                return End::Hung;
            }
            match heartbeat.beat(now) {
                Beat::Ping if !Self::write(running, "ping".into()) => return End::Hung,
                Beat::Hung => return End::Hung,
                Beat::Ping => {
                    if let Some(path) = &self.engine.log {
                        log::limit(path);
                    }
                }
                Beat::Quiet => {}
            }
        }
    }

    fn exited(&self, pid: u32, phase: Phase) {
        self.shared.update(|status| {
            status.phase = phase;
            status.engine = None;
            status.endpoint = None;
            status.retiring = Some(pid);
        });
    }

    fn stop(&self, running: Running, end: &End) -> Stopped {
        let Running { mut tree, input, pid, .. } = running;
        let deadline = Instant::now() + self.timing.stop_within;
        let phase = end.retiring_phase();
        drop(input);
        let left = !end.graceful() || tree.exited_by(deadline);
        let retire_by = if left { deadline } else { Instant::now() + CLEANUP_ATTEMPT };
        let seen = matches!(end, End::Exited) || (end.graceful() && left);
        if end.graceful() && left {
            self.exited(pid, phase);
        }
        let retired = tree
            .retire(retire_by, || {
                if !seen {
                    self.exited(pid, phase);
                }
            })
            .is_ok();
        Stopped {
            within_budget: left && retired && Instant::now() <= deadline,
            kept: (!retired).then_some(tree),
        }
    }

    fn close(&self, phase: Phase, failed: bool, retiring: Option<u32>, change: impl FnOnce(&mut Status)) {
        self.shared.update(|status| {
            status.phase = phase;
            status.engine = None;
            status.endpoint = None;
            status.retiring = retiring;
            status.failed_stops += u32::from(failed);
            change(status);
        });
    }

    fn cleanup(&self, kept: Option<Tree>) -> Option<Deferred> {
        let Some(mut tree) = kept else {
            return Some(Deferred::default());
        };
        let mut deferred = Deferred::default();
        let retiring = self.shared.lock().retiring;
        loop {
            let retired = tree.retire(Instant::now() + CLEANUP_ATTEMPT, || {}).is_ok();
            if retired {
                self.shared.update(|status| status.retiring = None);
            }
            loop {
                match self.rx.try_recv() {
                    Ok(Msg::Restart) => deferred.restart = true,
                    Ok(Msg::RestartStopped { reply, .. }) => {
                        let _ = reply.send(false);
                    }
                    Ok(Msg::Pause(reply)) => deferred.pause = Some(reply),
                    Ok(Msg::Shutdown(reply)) => {
                        self.shared.update(|status| status.phase = Phase::Ended);
                        let _ = reply.send(if retired {
                            Retirement::Retired(retiring)
                        } else {
                            Retirement::NotRetired(retiring)
                        });
                        return None;
                    }
                    Ok(Msg::Line(..) | Msg::Reply(..) | Msg::Resume) => {}
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return None,
                }
            }
            if retired {
                return Some(deferred);
            }
        }
    }

    fn grant(&self, reply: Sender<Paused>) -> bool {
        let before = self.shared.lock().phase;
        self.shared.update(|status| status.phase = Phase::Paused);
        let delivered = deliver(reply, &self.tx);
        if !delivered {
            self.shared.update(|status| status.phase = before);
        }
        delivered
    }

    fn resume(&mut self, kept: Option<Tree>, stopped: bool, otherwise: impl FnOnce(&mut Worker) -> Option<Parked>) -> Option<Parked> {
        let Some(deferred) = self.cleanup(kept) else {
            return Some(Parked::Quit);
        };
        if let Some(reply) = deferred.pause
            && self.grant(reply)
        {
            return Some(self.park(Hold::Paused { stopped }));
        }
        if deferred.restart {
            self.crashes.clear();
            self.shared.update(|status| status.crashes = 0);
            return None;
        }
        otherwise(self)
    }

    fn park(&mut self, mut hold: Hold) -> Parked {
        loop {
            let message = match hold {
                Hold::Delay(deadline) => match self.rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(message) => message,
                    Err(RecvTimeoutError::Timeout) => return Parked::Spawn,
                    Err(RecvTimeoutError::Disconnected) => return Parked::Quit,
                },
                Hold::Stopped | Hold::Paused { .. } => match self.rx.recv() {
                    Ok(message) => message,
                    Err(_) => return Parked::Quit,
                },
            };
            match (message, hold) {
                (Msg::Restart, Hold::Paused { .. }) => self.shared.update(|status| status.refused_restarts += 1),
                (Msg::Restart, _) => {
                    self.crashes.clear();
                    self.shared.update(|status| status.crashes = 0);
                    return Parked::Spawn;
                }
                (Msg::RestartStopped { episode, deadline, reply }, Hold::Stopped) if episode == self.shared.lock().stops && Instant::now() < deadline => {
                    self.crashes.clear();
                    self.shared.update(|status| {
                        status.phase = Phase::Starting;
                        status.crashes = 0;
                    });
                    let _ = reply.send(true);
                    return Parked::Spawn;
                }
                (Msg::RestartStopped { reply, .. }, _) => {
                    let _ = reply.send(false);
                }
                (Msg::Resume, Hold::Paused { stopped: true }) => {
                    self.shared.update(|status| status.phase = Phase::Stopped);
                    hold = Hold::Stopped;
                }
                (Msg::Resume, Hold::Paused { stopped: false }) => return Parked::Spawn,
                (Msg::Pause(reply), Hold::Paused { .. }) => drop(reply),
                (Msg::Pause(reply), _) => {
                    if self.grant(reply) {
                        hold = Hold::Paused {
                            stopped: matches!(hold, Hold::Stopped),
                        };
                    }
                }
                (Msg::Shutdown(reply), _) => {
                    self.shared.update(|status| status.phase = Phase::Ended);
                    let _ = reply.send(Retirement::Retired(None));
                    return Parked::Quit;
                }
                (Msg::Line(..) | Msg::Reply(..) | Msg::Resume, _) => {}
            }
        }
    }

    fn after(&mut self, end: End, pid: u32, stopped: Stopped) -> Option<Parked> {
        let Stopped { within_budget, kept } = stopped;
        let failed = !within_budget;
        let retiring = kept.is_some().then_some(pid);
        match end {
            End::Quit(reply) => {
                self.close(Phase::Ended, failed, retiring, |_| {});
                if let Some(reply) = reply {
                    let _ = reply.send(if within_budget {
                        Retirement::Retired(Some(pid))
                    } else {
                        Retirement::NotRetired(Some(pid))
                    });
                }
                drop(kept);
                Some(Parked::Quit)
            }
            End::Requested => {
                self.crashes.clear();
                self.close(Phase::Restarting, failed, retiring, |status| status.crashes = 0);
                self.resume(kept, false, |_| None)
            }
            End::Pause(reply) if within_budget => {
                self.close(Phase::Paused, false, None, |_| {});
                self.grant(reply).then(|| self.park(Hold::Paused { stopped: false }))
            }
            End::Pause(reply) => {
                self.close(Phase::Restarting, failed, retiring, |_| {});
                drop(reply);
                self.resume(kept, false, |_| None)
            }
            End::Exited | End::Hung => {
                let park = self.crashes.record(Instant::now());
                let crashes = self.crashes.count();
                let phase = if park { Phase::Stopped } else { Phase::Restarting };
                self.close(phase, failed, retiring, |status| status.crashes = crashes);
                self.resume(kept, park, |worker| {
                    let hold = if park {
                        Hold::Stopped
                    } else {
                        Hold::Delay(Instant::now() + worker.timing.restart_delay)
                    };
                    Some(worker.park(hold))
                })
            }
        }
    }

    fn run(mut self) {
        loop {
            let mut running = match self.spawn() {
                Ok(running) => running,
                Err(_) => {
                    self.shared.update(|status| status.phase = Phase::Stopped);
                    match self.park(Hold::Stopped) {
                        Parked::Spawn => continue,
                        Parked::Quit => return,
                    }
                }
            };
            let end = self.supervise(&mut running);
            let pid = running.pid;
            if matches!(end, End::Exited) {
                self.shared.update(|status| {
                    status.phase = Phase::Restarting;
                    status.engine = None;
                    status.endpoint = None;
                    status.retiring = Some(pid);
                });
            }
            let stopped = self.stop(running, &end);
            if let Some(Parked::Quit) = self.after(end, pid, stopped) {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Msg, deliver};
    use ownmcp_control::generated::{AccountInNeed, AssistantArrivedParams, FolderOpenResultResult, RegistryState};
    use ownmcp_control::{Arrivals, Autostart, Folders, Needs, Registry};
    use std::sync::mpsc::{self, TryRecvError};

    struct Off;

    impl Autostart for Off {
        fn enabled(&self) -> Result<bool, String> {
            Ok(false)
        }

        fn set(&self, _enabled: bool) -> Result<(), String> {
            Ok(())
        }
    }

    impl Registry for Off {
        fn state(&self) -> RegistryState {
            unreachable!()
        }

        fn refresh(&self) {}
    }

    impl Needs for Off {
        fn need(&self, _: Vec<AccountInNeed>, _: bool) {}
    }

    impl Arrivals for Off {
        fn arrived(&self, _: AssistantArrivedParams) -> bool {
            false
        }
    }

    impl Folders for Off {
        fn open_folder(&self, _: String, _: Box<dyn FnOnce(FolderOpenResultResult) + Send>) {}
    }

    #[cfg(unix)]
    #[test]
    fn a_pause_queued_while_the_last_cleanup_attempt_ends_the_tree_is_kept_for_the_resume() {
        use super::{Engine, Status, Timing, Worker};
        use crate::tree::Tree;
        use std::process::Command;
        use std::sync::Arc;

        let engine = Engine {
            program: "true".into(),
            args: Vec::new(),
            envs: Vec::new(),
            log: None,
        };
        let worker = Worker::new(engine, Timing::PRODUCT, Arc::new(Off), Arc::new(|_: &Status| {}));
        let tree = Tree::spawn(&mut Command::new("true")).expect("the tree starts");
        let (reply, _acknowledged) = mpsc::channel();
        worker.tx.send(Msg::Pause(reply)).expect("the queue takes the pause");
        let deferred = worker.cleanup(Some(tree)).expect("the cleanup reads no shutdown");
        assert!(deferred.pause.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_shutdown_queued_while_the_last_cleanup_attempt_ends_the_tree_reports_the_retired_engine() {
        use super::{Engine, Retirement, Status, Timing, Worker};
        use crate::tree::Tree;
        use std::process::Command;
        use std::sync::Arc;

        let engine = Engine {
            program: "true".into(),
            args: Vec::new(),
            envs: Vec::new(),
            log: None,
        };
        let worker = Worker::new(engine, Timing::PRODUCT, Arc::new(Off), Arc::new(|_: &Status| {}));
        worker.shared.update(|status| status.retiring = Some(4242));
        let tree = Tree::spawn(&mut Command::new("true")).expect("the tree starts");
        let (reply, answered) = mpsc::channel();
        worker.tx.send(Msg::Shutdown(reply)).expect("the queue takes the shutdown");
        assert!(worker.cleanup(Some(tree)).is_none());
        assert_eq!(answered.try_recv(), Ok(Retirement::Retired(Some(4242))));
    }

    #[cfg(unix)]
    #[test]
    fn lines_of_an_earlier_generation_neither_publish_an_endpoint_nor_answer_the_heartbeat() {
        use super::{End, Engine, Status, Timing, Worker};
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        let endpoints = Arc::new(Mutex::new(Vec::new()));
        let record = endpoints.clone();
        let hang_after = Duration::from_millis(500);
        let timing = Timing {
            ready_within: Duration::from_secs(10),
            ping_every: Duration::from_millis(100),
            hang_after,
            ..Timing::PRODUCT
        };
        let engine = Engine {
            program: "sleep".into(),
            args: vec!["30".into()],
            envs: Vec::new(),
            log: None,
        };
        let mut worker = Worker::new(
            engine,
            timing,
            Arc::new(Off),
            Arc::new(move |status: &Status| record.lock().unwrap_or_else(std::sync::PoisonError::into_inner).extend(status.endpoint.clone())),
        );
        worker.generation = 6;
        let mut running = worker.spawn().expect("the engine starts");
        let earlier = running.generation - 1;
        assert_eq!(earlier, 6);
        for (generation, line) in [(earlier, "ready /earlier"), (running.generation, "ready /current"), (earlier, "pong")] {
            worker.tx.send(Msg::Line(generation, line.into())).expect("the queue takes the line");
        }
        let (tx, done, sent) = (worker.tx.clone(), Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(Vec::new())));
        let (stop, sends) = (done.clone(), sent.clone());
        let feeding = std::thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) && tx.send(Msg::Line(earlier, "pong".into())).is_ok() {
                sends.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(Instant::now());
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        let started = Instant::now();
        let end = worker.supervise(&mut running);
        let ended = started.elapsed();
        done.store(true, Ordering::SeqCst);
        feeding.join().expect("the feeder ends");
        worker.stop(running, &end);
        let marks = std::iter::once(started)
            .chain(
                sent.lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .iter()
                    .copied()
                    .filter(|at| (started..=started + ended).contains(at)),
            )
            .chain(std::iter::once(started + ended))
            .collect::<Vec<_>>();
        let widest = marks
            .windows(2)
            .map(|pair| pair[1].saturating_duration_since(pair[0]))
            .max()
            .unwrap_or_default();
        let endpoints = endpoints.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        assert!(widest < hang_after, "the earlier pongs left a gap of {widest:?}");
        assert!(matches!(end, End::Hung) && ended < Duration::from_secs(2), "ended after {ended:?}");
        assert_eq!(*endpoints, ["/current"]);
    }

    #[test]
    fn a_restart_request_read_after_its_deadline_starts_nothing() {
        use super::{Engine, Phase, Status, Timing, Worker};
        use std::sync::Arc;
        use std::time::{Duration, Instant};

        let engine = Engine {
            program: "/nonexistent/ownmcp-engine".into(),
            args: Vec::new(),
            envs: Vec::new(),
            log: None,
        };
        let worker = Worker::new(engine, Timing::PRODUCT, Arc::new(Off), Arc::new(|_: &Status| {}));
        let (tx, shared) = (worker.tx.clone(), worker.shared.clone());
        let (reply, answered) = mpsc::channel();
        tx.send(Msg::RestartStopped {
            episode: 1,
            deadline: Instant::now(),
            reply,
        })
        .expect("the queue takes the request");
        let running = std::thread::spawn(move || worker.run());
        assert_eq!(answered.recv_timeout(Duration::from_secs(5)), Ok(false));
        let status = shared.lock().clone();
        assert_eq!((status.phase, status.stops, status.spawns), (Phase::Stopped, 1, 0));
        let (stop, _done) = mpsc::channel();
        tx.send(Msg::Shutdown(stop)).expect("the queue takes the shutdown");
        running.join().expect("the worker ends");
    }

    #[test]
    fn a_pause_handed_over_but_never_read_resumes_the_engine() {
        let (tx, rx) = mpsc::channel();
        let (reply, acknowledged) = mpsc::channel();
        assert!(deliver(reply, &tx));
        drop(acknowledged);
        assert!(matches!(rx.try_recv(), Ok(Msg::Resume)));
    }

    #[test]
    fn a_pause_whose_caller_left_before_the_handover_sends_no_resume() {
        let (tx, rx) = mpsc::channel();
        let (reply, acknowledged) = mpsc::channel();
        drop(acknowledged);
        assert!(!deliver(reply, &tx));
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
    }

    #[test]
    fn a_pause_held_by_its_caller_resumes_the_engine_when_dropped() {
        let (tx, rx) = mpsc::channel();
        let (reply, acknowledged) = mpsc::channel();
        assert!(deliver(reply, &tx));
        let paused = acknowledged.recv().expect("the pause");
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        drop(paused);
        assert!(matches!(rx.try_recv(), Ok(Msg::Resume)));
    }
}
