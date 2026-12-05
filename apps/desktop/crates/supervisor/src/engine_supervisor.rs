use crate::decisions::{Beat, Crashes, Heartbeat};
use crate::record::{RECORD_BYTES, records};
use crate::tree::Tree;
use ownmcp_control::{Autostart, answer};
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufReader, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender, TryRecvError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

pub const REMOVED_VARIABLES: [&str; 2] = ["BUN_BE_BUN", "BUN_OPTIONS"];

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
        ready_within: Duration::from_secs(5),
        ping_every: Duration::from_secs(1),
        hang_after: Duration::from_secs(15),
        restart_delay: Duration::from_millis(500),
        burst_limit: 5,
        burst_window: Duration::from_secs(60),
        stop_within: Duration::from_secs(10),
    };
}

#[derive(Debug, PartialEq, Eq)]
pub struct StopNotAcknowledged;

pub type Handler = Arc<dyn Autostart + Send + Sync>;

type Listener = Arc<dyn Fn(&Status) + Send + Sync>;

enum Msg {
    Line(u64, String),
    Pause(Sender<bool>),
    Resume,
    Restart,
    Shutdown(Sender<()>),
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
            change(&mut status);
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
    tx: Sender<Msg>,
}

impl Drop for Paused {
    fn drop(&mut self) {
        let _ = self.tx.send(Msg::Resume);
    }
}

impl Supervisor {
    pub fn start(engine: Engine, timing: Timing, handler: Handler, listener: Listener) -> std::io::Result<Supervisor> {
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
            }),
            changed: Condvar::new(),
            listener,
        });
        let worker = Worker {
            engine,
            timing,
            crashes: Crashes::new(timing.burst_window, timing.burst_limit),
            handler,
            tx: tx.clone(),
            rx,
            shared: shared.clone(),
            generation: 0,
        };
        thread::Builder::new().name("engine-supervisor".into()).spawn(move || worker.run())?;
        Ok(Supervisor { tx, shared, timing })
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

    pub fn pause(&self) -> Result<Paused, StopNotAcknowledged> {
        let (reply, acknowledged) = mpsc::channel();
        self.tx.send(Msg::Pause(reply)).map_err(|_| StopNotAcknowledged)?;
        match acknowledged.recv_timeout(self.timing.stop_within + ANSWER_SLACK) {
            Ok(true) => Ok(Paused { tx: self.tx.clone() }),
            _ => Err(StopNotAcknowledged),
        }
    }

    pub fn shutdown(&self) {
        let (reply, done) = mpsc::channel();
        if self.tx.send(Msg::Shutdown(reply)).is_ok() {
            let _ = done.recv_timeout(self.timing.stop_within + ANSWER_SLACK);
        }
    }
}

enum End {
    Exited,
    Hung,
    Requested,
    Pause(Sender<bool>),
    Quit(Option<Sender<()>>),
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

enum Read {
    Ready,
    Late,
    Stalled,
    Other,
}

#[derive(Default)]
struct Deferred {
    restart: bool,
    pause: Option<Sender<bool>>,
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
    fn command(&self) -> std::io::Result<Command> {
        let mut command = Command::new(&self.engine.program);
        command.args(&self.engine.args).envs(self.engine.envs.iter().map(|(key, value)| (key, value)));
        for variable in REMOVED_VARIABLES {
            command.env_remove(variable);
        }
        let stderr = match &self.engine.log {
            Some(path) => Stdio::from(File::options().create(true).append(true).open(path)?),
            None => Stdio::null(),
        };
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(stderr);
        Ok(command)
    }

    fn spawn(&mut self) -> std::io::Result<Running> {
        let ready_by = Instant::now() + self.timing.ready_within;
        let mut tree = Tree::spawn(&mut self.command()?)?;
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
            && let Some(reply) = answer(line, self.handler.as_ref())
            && !Self::write(running, reply)
        {
            Read::Stalled
        } else {
            Read::Other
        }
    }

    fn supervise(&self, running: &mut Running) -> End {
        let mut ready = false;
        let mut heartbeat = Heartbeat::new(self.timing.ping_every, self.timing.hang_after, Instant::now());
        loop {
            match self.rx.recv_timeout(TICK.min(self.timing.ping_every)) {
                Ok(Msg::Line(generation, line)) if generation == running.generation => match self.read(running, ready, &line, &mut heartbeat) {
                    Read::Ready => ready = true,
                    Read::Late | Read::Stalled => return End::Hung,
                    Read::Other => {}
                },
                Ok(Msg::Pause(reply)) => return End::Pause(reply),
                Ok(Msg::Restart) => return End::Requested,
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
                Beat::Ping | Beat::Quiet => {}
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
        loop {
            if tree.retire(Instant::now() + CLEANUP_ATTEMPT, || {}).is_ok() {
                self.shared.update(|status| status.retiring = None);
                return Some(deferred);
            }
            loop {
                match self.rx.try_recv() {
                    Ok(Msg::Restart) => deferred.restart = true,
                    Ok(Msg::Pause(reply)) => {
                        if let Some(earlier) = deferred.pause.replace(reply) {
                            let _ = earlier.send(false);
                        }
                    }
                    Ok(Msg::Shutdown(reply)) => {
                        self.shared.update(|status| status.phase = Phase::Ended);
                        let _ = reply.send(());
                        return None;
                    }
                    Ok(Msg::Line(..) | Msg::Resume) => {}
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return None,
                }
            }
        }
    }

    fn pause_with(&mut self, reply: Sender<bool>, stopped: bool) -> Option<Parked> {
        let before = self.shared.lock().phase;
        self.shared.update(|status| status.phase = Phase::Paused);
        if reply.send(true).is_err() {
            self.shared.update(|status| status.phase = before);
            return None;
        }
        Some(self.hold_paused(stopped))
    }

    fn hold_paused(&mut self, stopped: bool) -> Parked {
        match self.park(true, None) {
            Parked::Spawn if stopped => {
                self.shared.update(|status| status.phase = Phase::Stopped);
                self.park(false, None)
            }
            parked => parked,
        }
    }

    fn resume(&mut self, deferred: Deferred, stopped: bool, otherwise: impl FnOnce(&mut Worker) -> Option<Parked>) -> Option<Parked> {
        if let Some(reply) = deferred.pause
            && let Some(parked) = self.pause_with(reply, stopped)
        {
            return Some(parked);
        }
        if deferred.restart {
            self.crashes.clear();
            self.shared.update(|status| status.crashes = 0);
            return None;
        }
        otherwise(self)
    }

    fn park(&mut self, paused: bool, until: Option<Instant>) -> Parked {
        loop {
            let message = match until {
                Some(deadline) => match self.rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(message) => message,
                    Err(RecvTimeoutError::Timeout) => return Parked::Spawn,
                    Err(RecvTimeoutError::Disconnected) => return Parked::Quit,
                },
                None => match self.rx.recv() {
                    Ok(message) => message,
                    Err(_) => return Parked::Quit,
                },
            };
            match message {
                Msg::Restart if paused => self.shared.update(|status| status.refused_restarts += 1),
                Msg::Restart => {
                    self.crashes.clear();
                    self.shared.update(|status| status.crashes = 0);
                    return Parked::Spawn;
                }
                Msg::Resume if paused => return Parked::Spawn,
                Msg::Pause(reply) if paused => {
                    let _ = reply.send(false);
                }
                Msg::Pause(reply) => {
                    if let Some(parked) = self.pause_with(reply, until.is_none()) {
                        return parked;
                    }
                }
                Msg::Shutdown(reply) => {
                    self.shared.update(|status| status.phase = Phase::Ended);
                    let _ = reply.send(());
                    return Parked::Quit;
                }
                Msg::Line(..) | Msg::Resume => {}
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
                    let _ = reply.send(());
                }
                drop(kept);
                Some(Parked::Quit)
            }
            End::Requested => {
                self.crashes.clear();
                self.close(Phase::Restarting, failed, retiring, |status| status.crashes = 0);
                let deferred = self.cleanup(kept)?;
                self.resume(deferred, false, |_| None)
            }
            End::Pause(reply) if within_budget => {
                self.close(Phase::Paused, false, None, |_| {});
                if reply.send(true).is_err() {
                    return None;
                }
                Some(self.hold_paused(false))
            }
            End::Pause(reply) => {
                self.close(Phase::Restarting, failed, retiring, |_| {});
                let _ = reply.send(false);
                let deferred = self.cleanup(kept)?;
                self.resume(deferred, false, |_| None)
            }
            End::Exited | End::Hung => {
                let park = self.crashes.record(Instant::now());
                let crashes = self.crashes.count();
                let phase = if park { Phase::Stopped } else { Phase::Restarting };
                self.close(phase, failed, retiring, |status| status.crashes = crashes);
                let deferred = self.cleanup(kept)?;
                self.resume(deferred, park, |worker| {
                    let until = (!park).then(|| Instant::now() + worker.timing.restart_delay);
                    Some(worker.park(false, until))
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
                    match self.park(false, None) {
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
