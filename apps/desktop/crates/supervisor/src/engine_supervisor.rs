use crate::decisions::{Beat, Crashes, Heartbeat};
use crate::record::{RECORD_BYTES, records};
use crate::tree::Tree;
use ownmcp_control::{Autostart, answer};
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufReader, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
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
    pub spawns: u32,
    pub crashes: u32,
    pub refused_restarts: u32,
    pub unended_trees: u32,
}

pub struct Engine {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub envs: Vec<(OsString, OsString)>,
    pub log: Option<PathBuf>,
}

#[derive(Clone, Copy, Debug)]
pub struct Timing {
    pub ping_every: Duration,
    pub hang_after: Duration,
    pub restart_delay: Duration,
    pub burst_limit: u32,
    pub burst_window: Duration,
    pub stop_grace: Duration,
    pub stop_acknowledged_within: Duration,
    pub end_within: Duration,
}

impl Timing {
    pub const PRODUCT: Timing = Timing {
        ping_every: Duration::from_secs(1),
        hang_after: Duration::from_secs(15),
        restart_delay: Duration::from_millis(500),
        burst_limit: 5,
        burst_window: Duration::from_secs(60),
        stop_grace: Duration::from_secs(6),
        stop_acknowledged_within: Duration::from_secs(10),
        end_within: Duration::from_secs(5),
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
                spawns: 0,
                crashes: 0,
                refused_restarts: 0,
                unended_trees: 0,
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
        match acknowledged.recv_timeout(self.timing.stop_acknowledged_within + self.timing.end_within + Duration::from_secs(1)) {
            Ok(true) => Ok(Paused { tx: self.tx.clone() }),
            _ => Err(StopNotAcknowledged),
        }
    }

    pub fn shutdown(&self) {
        let (reply, done) = mpsc::channel();
        if self.tx.send(Msg::Shutdown(reply)).is_ok() {
            let _ = done.recv_timeout(self.timing.stop_grace + self.timing.end_within + Duration::from_secs(1));
        }
    }
}

enum End {
    Exited,
    Hung,
    Requested,
    Pause(Sender<bool>, bool),
    Quit(Option<Sender<()>>),
}

enum Parked {
    Spawn,
    Quit,
}

struct Running {
    tree: Tree,
    stdin: Option<ChildStdin>,
    generation: u64,
}

const TICK: Duration = Duration::from_millis(50);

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
        let mut tree = Tree::spawn(&mut self.command()?, self.timing.end_within)?;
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
        let pid = tree.id();
        self.shared.update(|status| {
            status.phase = Phase::Starting;
            status.engine = Some(pid);
            status.endpoint = None;
            status.spawns += 1;
        });
        Ok(Running {
            stdin: tree.stdin(),
            tree,
            generation,
        })
    }

    fn exited_within(running: &mut Running, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        loop {
            if running.tree.exited() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn finish(running: Running) -> bool {
        let Running { tree, stdin, .. } = running;
        drop(stdin);
        tree.end().is_ok()
    }

    fn close(&self, phase: Phase, ended: bool, change: impl FnOnce(&mut Status)) {
        self.shared.update(|status| {
            status.phase = phase;
            status.engine = None;
            status.endpoint = None;
            status.unended_trees += u32::from(!ended);
            change(status);
        });
    }

    fn write(running: &mut Running, line: &str) {
        if let Some(stdin) = running.stdin.as_mut() {
            let _ = stdin
                .write_all(line.as_bytes())
                .and_then(|()| stdin.write_all(b"\n"))
                .and_then(|()| stdin.flush());
        }
    }

    fn read(&self, running: &mut Running, line: &str, heartbeat: &mut Heartbeat) {
        if line == "pong" {
            heartbeat.answer(Instant::now());
        } else if let Some(endpoint) = line.strip_prefix("ready ") {
            let endpoint = endpoint.to_owned();
            self.shared.update(|status| {
                status.phase = Phase::Running;
                status.endpoint = Some(endpoint);
            });
        } else if line.starts_with('{')
            && let Some(reply) = answer(line, self.handler.as_ref())
        {
            Self::write(running, &reply);
        }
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
                    if reply.send(true).is_ok() {
                        self.shared.update(|status| status.phase = Phase::Paused);
                        return self.park(true, None);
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

    fn supervise(&self, running: &mut Running) -> End {
        let mut heartbeat = Heartbeat::new(self.timing.ping_every, self.timing.hang_after, Instant::now());
        loop {
            match self.rx.recv_timeout(TICK.min(self.timing.ping_every)) {
                Ok(Msg::Line(generation, line)) if generation == running.generation => self.read(running, &line, &mut heartbeat),
                Ok(Msg::Pause(reply)) => {
                    running.stdin.take();
                    let acknowledged = Self::exited_within(running, self.timing.stop_acknowledged_within);
                    return End::Pause(reply, acknowledged);
                }
                Ok(Msg::Restart) => {
                    running.stdin.take();
                    Self::exited_within(running, self.timing.stop_grace);
                    return End::Requested;
                }
                Ok(Msg::Shutdown(reply)) => {
                    self.shared.update(|status| {
                        status.phase = Phase::ShuttingDown;
                        status.endpoint = None;
                    });
                    running.stdin.take();
                    Self::exited_within(running, self.timing.stop_grace);
                    return End::Quit(Some(reply));
                }
                Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return End::Quit(None),
            }
            if running.tree.exited() {
                return End::Exited;
            }
            match heartbeat.beat(Instant::now()) {
                Beat::Ping => Self::write(running, "ping"),
                Beat::Hung => return End::Hung,
                Beat::Quiet => {}
            }
        }
    }

    fn after(&mut self, end: End, ended: bool) -> Option<Parked> {
        match end {
            End::Quit(reply) => {
                self.close(Phase::Ended, ended, |_| {});
                if let Some(reply) = reply {
                    let _ = reply.send(());
                }
                Some(Parked::Quit)
            }
            End::Requested => {
                self.crashes.clear();
                self.close(Phase::Restarting, ended, |status| status.crashes = 0);
                None
            }
            End::Pause(reply, exited) if exited && ended => {
                self.close(Phase::Paused, ended, |_| {});
                if reply.send(true).is_err() {
                    return None;
                }
                Some(self.park(true, None))
            }
            End::Pause(reply, _) => {
                self.close(Phase::Restarting, ended, |_| {});
                let _ = reply.send(false);
                None
            }
            End::Exited | End::Hung => {
                let park = self.crashes.record(Instant::now());
                let crashes = self.crashes.count();
                let phase = if park { Phase::Stopped } else { Phase::Restarting };
                self.close(phase, ended, |status| status.crashes = crashes);
                let until = (!park).then(|| Instant::now() + self.timing.restart_delay);
                Some(self.park(false, until))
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
            let ended = Self::finish(running);
            if let Some(Parked::Quit) = self.after(end, ended) {
                return;
            }
        }
    }
}
