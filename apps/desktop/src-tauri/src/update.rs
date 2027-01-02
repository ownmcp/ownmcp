use crate::automatic::Automatic;
use crate::comeback::Comeback;
use crate::idle::Idle;
use crate::links::Links;
use crate::now_millis;
use crate::releases::Releases;
use crate::updating::{Tell, Updating};
use ownmcp_supervisor::{Paused, Supervisor};
use ownmcp_trust::{Download, Selected, UpdaterKey};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_updater::{Update, Updater, UpdaterBuilder, UpdaterExt};
use tokio::sync::Mutex;
use tokio::time::{Instant, timeout_at};

pub const TARGET: &str = if cfg!(target_os = "macos") {
    "darwin-aarch64-app"
} else if cfg!(windows) {
    "windows-x86_64-nsis"
} else {
    "linux-x86_64-deb"
};

pub const STALL: Duration = Duration::from_secs(10);
const AT_START: Duration = Duration::from_secs(4);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Download,
    Integrity,
    Space,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Checked {
    Unanswered,
    Current,
    Ready { version: String },
    ByHand { version: String },
    Failed { version: String, phase: Phase },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Applied {
    NoCandidate,
    Damaged,
    Unavailable,
    Withdrawn,
    Changed,
    Deferred,
    Untrusted,
    Busy,
    StopRefused,
    HandedOff,
    ApplyFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cause {
    Person,
    Idle,
    Start { deadline: Instant },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Stage {
    Accepted,
    StopRefused,
    HandedOff,
    ApplyFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Attempt {
    at: u64,
    automatic: bool,
    stage: Stage,
}

type Attempts = BTreeMap<String, Vec<Attempt>>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Waiting {
    pub version: String,
    pub failed: bool,
}

const AUTOMATIC_ATTEMPTS: usize = 2;
const BETWEEN_ATTEMPTS: Duration = Duration::from_hours(24);

struct Prepared {
    update: Update,
    bytes: Vec<u8>,
    digest: String,
}

pub trait Stop: Send + Sync {
    type Held: Send;
    fn may_restart(&self) -> bool;
    fn stop(&self) -> Option<Self::Held>;
}

pub trait Apply: Send + Sync {
    fn apply(&self, update: &Update, bytes: &[u8], cause: Cause) -> tauri_plugin_updater::Result<()>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Unreachable,
    Unlisted,
    Refused,
    Full,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Authorized {
    Key(UpdaterKey),
    Withdrawn,
    Unverified,
}

pub trait Trust: Send + Sync {
    fn key(&self) -> impl Future<Output = Authorized> + Send;
    fn select(&self, version: &str, file: &str, key: &UpdaterKey, download: Download<'_>) -> impl Future<Output = Result<Selected, Refusal>> + Send;
}

pub enum Host {
    Deb,
    Bundle(PathBuf),
    Nsis,
}

impl Host {
    pub fn current() -> tauri_plugin_updater::Result<Host> {
        if cfg!(target_os = "linux") {
            Ok(Host::Deb)
        } else if cfg!(target_os = "macos") {
            Ok(Host::Bundle(tauri_plugin_updater::extract_path_from_executable(&std::env::current_exe()?)?))
        } else {
            Ok(Host::Nsis)
        }
    }

    fn unattended(&self) -> bool {
        match self {
            Host::Deb => false,
            Host::Nsis => true,
            Host::Bundle(app) => writable(app) && app.parent().is_some_and(writable),
        }
    }
}

#[cfg(unix)]
fn writable(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes()).is_ok_and(|path| unsafe { libc::access(path.as_ptr(), libc::W_OK) } == 0)
}

#[cfg(not(unix))]
fn writable(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|metadata| !metadata.permissions().readonly())
}

pub type Clock = Box<dyn Fn() -> u64 + Send + Sync>;

type Build = Box<dyn Fn(&str) -> tauri_plugin_updater::Result<Updater> + Send + Sync>;

pub fn configured(builder: UpdaterBuilder) -> tauri_plugin_updater::Result<Updater> {
    builder
        .target(TARGET)
        .configure_client(|client| client.connect_timeout(STALL).read_timeout(STALL))
        .on_before_exit(|| {})
        .build()
}

pub struct Updates<S, A, T> {
    dir: PathBuf,
    installed: Version,
    clock: Clock,
    host: Host,
    updater: Build,
    trust: T,
    stop: S,
    apply: A,
    slot: Mutex<()>,
}

pub const FOLDER: &str = "update";
const RELEASE: &str = "candidate.json";
const BYTES: &str = "candidate.bin";
const KEY: &str = "candidate.key";
const DIGEST: &str = "candidate.sha256";
const ATTEMPTS: &str = "attempts.json";

pub struct Parts<S, A, T> {
    pub dir: PathBuf,
    pub installed: Version,
    pub clock: Clock,
    pub host: Host,
    pub updater: Build,
    pub trust: T,
    pub stop: S,
    pub apply: A,
}

impl<S: Stop, A: Apply, T: Trust> Updates<S, A, T> {
    pub fn new(parts: Parts<S, A, T>) -> Updates<S, A, T> {
        let Parts {
            dir,
            installed,
            clock,
            host,
            updater,
            trust,
            stop,
            apply,
        } = parts;
        Updates {
            dir,
            installed,
            clock,
            host,
            updater,
            trust,
            stop,
            apply,
            slot: Mutex::new(()),
        }
    }

    pub async fn check(&self, downloading: impl FnOnce(&str)) -> Checked {
        let _slot = self.slot.lock().await;
        let Authorized::Key(key) = self.trust.key().await else {
            return Checked::Unanswered;
        };
        let Ok(updater) = (self.updater)(&key.pubkey) else {
            return Checked::Unanswered;
        };
        let update = match updater.check().await {
            Ok(Some(update)) if eligible(&update) => update,
            Ok(None) => {
                self.clear();
                return Checked::Current;
            }
            Ok(Some(_)) | Err(_) => return Checked::Unanswered,
        };
        let Some(file) = file(&update) else {
            return Checked::Unanswered;
        };
        let version = update.version.clone();
        let failed = |phase| Checked::Failed {
            version: version.clone(),
            phase,
        };
        let refused = |refusal| match refusal {
            Refusal::Unlisted => Checked::Unanswered,
            Refusal::Unreachable => failed(Phase::Download),
            Refusal::Refused => failed(Phase::Integrity),
            Refusal::Full => failed(Phase::Space),
        };
        if !self.host.unattended() {
            return match self.trust.select(&version, &file, &key, Download::Never).await {
                Ok(_) => Checked::ByHand { version },
                Err(refusal) => refused(refusal),
            };
        }
        let known = self.intact(&updater, &update, &key);
        if known.is_none() {
            downloading(&version);
        }
        let download = known.as_deref().map_or(Download::Always, Download::Unless);
        let staged = match self.trust.select(&version, &file, &key, download).await {
            Ok(Selected { staged: Some(staged), .. }) => staged,
            Ok(Selected { staged: None, .. }) => return Checked::Ready { version },
            Err(refusal) => return refused(refusal),
        };
        let read = fs::read(&staged.path);
        let _ = fs::remove_file(&staged.path);
        let Ok(bytes) = read else {
            return failed(Phase::Download);
        };
        if bytes.len() as u64 != staged.length || digest(&bytes) != staged.sha256 || update.verify(&bytes).is_err() {
            return failed(Phase::Integrity);
        }
        match self.keep(&update, &bytes, &staged.sha256, &key.key_id) {
            Ok(()) => Checked::Ready { version },
            Err(error) if is_full(&error) => failed(Phase::Space),
            Err(_) => failed(Phase::Download),
        }
    }

    pub fn waiting(&self) -> Option<Waiting> {
        let release: serde_json::Value = serde_json::from_slice(&fs::read(self.dir.join(RELEASE)).ok()?).ok()?;
        let version = release["version"].as_str()?.trim_start_matches('v').to_owned();
        if Version::parse(&version).is_ok_and(|waiting| waiting <= self.installed) {
            self.clear();
            let _ = fs::remove_file(self.dir.join(ATTEMPTS));
            return None;
        }
        let digest = fs::read_to_string(self.dir.join(DIGEST)).ok()?;
        let failed = self.attempts(&digest).last().is_some_and(|last| match last.stage {
            Stage::Accepted => false,
            Stage::HandedOff => !Comeback::is_under_way(&self.dir, (self.clock)(), &self.installed.to_string()),
            Stage::StopRefused | Stage::ApplyFailed => true,
        });
        Some(Waiting { version, failed })
    }

    pub fn starts_by_itself(&self) -> bool {
        if !self.host.unattended() || self.waiting().is_none() {
            return false;
        }
        let Ok(digest) = fs::read_to_string(self.dir.join(DIGEST)) else {
            return false;
        };
        let attempts = self.attempts(&digest);
        let is_due = attempts
            .last()
            .is_none_or(|last| u128::from((self.clock)().abs_diff(last.at)) >= BETWEEN_ATTEMPTS.as_millis());
        is_due && attempts.iter().filter(|attempt| attempt.automatic).count() < AUTOMATIC_ATTEMPTS
    }

    pub fn may_restart(&self) -> bool {
        self.stop.may_restart()
    }

    pub async fn install_at_start(&self, deadline: Instant) -> Option<Applied> {
        if !self.may_restart() || !self.starts_by_itself() {
            return None;
        }
        Some(self.apply(Cause::Start { deadline }).await)
    }

    pub fn installed(&self) -> &Version {
        &self.installed
    }

    pub fn unattended(&self) -> bool {
        self.host.unattended()
    }

    pub async fn apply(&self, cause: Cause) -> Applied {
        let prepared = async {
            let slot = self.slot.lock().await;
            self.prepare().await.map(|prepared| (slot, prepared))
        };
        let prepared = match cause {
            Cause::Person | Cause::Idle => prepared.await,
            Cause::Start { deadline } => timeout_at(deadline, prepared).await.unwrap_or(Err(Applied::Deferred)),
        };
        match prepared {
            Ok(_) if cause == Cause::Idle && !self.may_restart() => Applied::Busy,
            Ok((_slot, prepared)) => self.replace(&prepared, cause),
            Err(applied) => applied,
        }
    }

    async fn prepare(&self) -> Result<Prepared, Applied> {
        if !self.host.unattended() {
            return Err(Applied::Unavailable);
        }
        let Some((release, bytes)) = self.candidate() else {
            return Err(Applied::NoCandidate);
        };
        let digest = digest(&bytes);
        if self.kept(DIGEST).as_deref() != Some(digest.as_str()) {
            return Err(self.discarded(Applied::Damaged));
        }
        let key = match self.trust.key().await {
            Authorized::Key(key) => key,
            Authorized::Withdrawn => return Err(self.discarded(Applied::Untrusted)),
            Authorized::Unverified => return Err(Applied::Deferred),
        };
        if self.kept(KEY).as_deref() != Some(key.key_id.as_str()) {
            return Err(self.discarded(Applied::Untrusted));
        }
        let Ok(updater) = (self.updater)(&key.pubkey) else {
            return Err(Applied::Deferred);
        };
        let cached = match updater.restore_update(release) {
            Ok(Some(update)) if eligible(&update) && update.verify(&bytes).is_ok() => update,
            Ok(None) => return Err(self.discarded(Applied::NoCandidate)),
            Ok(Some(_)) | Err(_) => return Err(self.discarded(Applied::Damaged)),
        };
        let fresh = match updater.check().await {
            Ok(Some(fresh)) if eligible(&fresh) => fresh,
            Ok(None) => return Err(self.discarded(Applied::Withdrawn)),
            Ok(Some(_)) | Err(_) => return Err(Applied::Deferred),
        };
        if offer(&fresh) != offer(&cached) {
            return Err(self.discarded(Applied::Changed));
        }
        let Some(file) = file(&cached) else {
            return Err(self.discarded(Applied::Damaged));
        };
        match self.trust.select(&cached.version, &file, &key, Download::Never).await {
            Ok(selected) if selected.sha256 == digest => {}
            Ok(_) => return Err(self.discarded(Applied::Changed)),
            Err(Refusal::Refused | Refusal::Unlisted) => return Err(self.discarded(Applied::Withdrawn)),
            Err(Refusal::Unreachable | Refusal::Full) => return Err(Applied::Deferred),
        }
        if !self.host.unattended() {
            return Err(Applied::Unavailable);
        }
        Ok(Prepared { update: cached, bytes, digest })
    }

    fn replace(&self, prepared: &Prepared, cause: Cause) -> Applied {
        let Prepared { update, bytes, digest } = prepared;
        let mut list = self.attempts(digest);
        let last = list.len();
        list.push(Attempt {
            at: (self.clock)(),
            automatic: cause != Cause::Person,
            stage: Stage::Accepted,
        });
        if self.record(digest, &list).is_err() {
            return Applied::Deferred;
        }
        let Some(held) = self.stop.stop() else {
            list[last].stage = Stage::StopRefused;
            let _ = self.record(digest, &list);
            return Applied::StopRefused;
        };
        list[last].stage = Stage::HandedOff;
        if self.record(digest, &list).is_err() {
            drop(held);
            return Applied::Deferred;
        }
        if self.apply.apply(update, bytes, cause).is_ok() {
            return Applied::HandedOff;
        }
        list[last].stage = Stage::ApplyFailed;
        let _ = self.record(digest, &list);
        drop(held);
        Applied::ApplyFailed
    }

    fn intact(&self, updater: &Updater, update: &Update, key: &UpdaterKey) -> Option<String> {
        let (release, bytes) = self.candidate()?;
        let cached = updater.restore_update(release).ok().flatten()?;
        let digest = digest(&bytes);
        let is_same = offer(&cached) == offer(update) && self.kept(DIGEST)? == digest && self.kept(KEY)? == key.key_id;
        is_same.then_some(digest)
    }

    fn kept(&self, file: &str) -> Option<String> {
        fs::read_to_string(self.dir.join(file)).ok()
    }

    fn discarded(&self, applied: Applied) -> Applied {
        self.clear();
        applied
    }

    fn keep(&self, update: &Update, bytes: &[u8], sha256: &str, key_id: &str) -> io::Result<()> {
        durable(&self.dir.join(BYTES), bytes)?;
        durable(&self.dir.join(DIGEST), sha256.as_bytes())?;
        durable(&self.dir.join(KEY), key_id.as_bytes())?;
        durable(&self.dir.join(RELEASE), &serde_json::to_vec(&update.raw_json)?)
    }

    fn candidate(&self) -> Option<(serde_json::Value, Vec<u8>)> {
        let release = serde_json::from_slice(&fs::read(self.dir.join(RELEASE)).ok()?).ok()?;
        Some((release, fs::read(self.dir.join(BYTES)).ok()?))
    }

    fn clear(&self) {
        let _ = fs::remove_file(self.dir.join(RELEASE));
        let _ = fs::remove_file(self.dir.join(BYTES));
        let _ = fs::remove_file(self.dir.join(KEY));
        let _ = fs::remove_file(self.dir.join(DIGEST));
        let _ = synced(&self.dir);
    }

    fn recorded(&self) -> Attempts {
        fs::read(self.dir.join(ATTEMPTS))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn attempts(&self, digest: &str) -> Vec<Attempt> {
        self.recorded().remove(digest).unwrap_or_default()
    }

    fn record(&self, digest: &str, list: &[Attempt]) -> io::Result<()> {
        let mut recorded = self.recorded();
        recorded.insert(digest.to_owned(), list.to_vec());
        durable(&self.dir.join(ATTEMPTS), &serde_json::to_vec(&recorded)?)
    }
}

pub struct Supervised {
    supervisor: Supervisor,
    automatic: Arc<Automatic>,
    idle: Arc<Idle>,
    app: AppHandle,
}

impl Stop for Supervised {
    type Held = Paused;

    fn may_restart(&self) -> bool {
        self.automatic.is_on() && self.idle.is_idle(std::time::Instant::now()) && !crate::is_open(&self.app)
    }

    fn stop(&self) -> Option<Paused> {
        self.supervisor.pause().ok()
    }
}

pub struct Installer {
    app: AppHandle,
    dir: PathBuf,
}

impl Installer {
    fn install(&self, update: &Update, bytes: &[u8], comeback: &Comeback) -> tauri_plugin_updater::Result<()> {
        if let Err(error) = comeback.leave(&self.dir) {
            eprintln!("ComebackFailed: {error}");
        }
        update.install(bytes).inspect_err(|_| Comeback::forget(&self.dir))
    }
}

pub fn restart(app: &AppHandle) -> ! {
    #[cfg(target_os = "linux")]
    crate::folder::system::give_back();
    app.restart()
}

impl Apply for Installer {
    fn apply(&self, update: &Update, bytes: &[u8], cause: Cause) -> tauri_plugin_updater::Result<()> {
        let comeback = Comeback::after(
            cause,
            crate::is_open(&self.app),
            self.app.package_info().version.to_string(),
            self.app.state::<Links>().kept(),
            now_millis(),
        );
        self.install(update, bytes, &comeback)?;
        restart(&self.app)
    }
}

struct NoEngine {
    automatic: Automatic,
}

impl Stop for NoEngine {
    type Held = ();

    fn may_restart(&self) -> bool {
        self.automatic.is_on()
    }

    fn stop(&self) -> Option<()> {
        Some(())
    }
}

struct AtStart {
    installer: Installer,
    hidden: bool,
    links: Vec<String>,
}

impl Apply for AtStart {
    fn apply(&self, update: &Update, bytes: &[u8], _: Cause) -> tauri_plugin_updater::Result<()> {
        let comeback = Comeback {
            from: self.installer.app.package_info().version.to_string(),
            at: now_millis(),
            hidden: self.hidden,
            settings: false,
            links: self.links.clone(),
        };
        self.installer.install(update, bytes, &comeback)?;
        crate::start_successor(&self.installer.app)
    }
}

pub type Shell = Updating<Supervised, Installer, Releases>;

type SetUp<T> = Result<T, Box<dyn std::error::Error>>;

fn built<S: Stop, A: Apply>(app: &AppHandle, stop: S, apply: impl FnOnce(Installer) -> A) -> SetUp<Updates<S, A, Releases>> {
    let handle = app.clone();
    let dir = folder(app)?;
    let installed = app.package_info().version.clone();
    Ok(Updates::new(Parts {
        host: Host::current()?,
        updater: Box::new(move |pubkey| configured(handle.updater_builder().pubkey(pubkey))),
        trust: Releases::new(dir.join("trust"), installed.clone()),
        clock: Box::new(now_millis),
        stop,
        apply: apply(Installer {
            app: app.clone(),
            dir: dir.clone(),
        }),
        installed,
        dir,
    }))
}

pub fn folder(app: &impl Manager<Wry>) -> tauri::Result<PathBuf> {
    Ok(app.path().app_data_dir()?.join(FOLDER))
}

pub fn shell(app: &AppHandle, supervisor: Supervisor, automatic: Arc<Automatic>, idle: Arc<Idle>, tell: Tell) -> SetUp<Shell> {
    let supervised = Supervised {
        supervisor,
        automatic,
        idle,
        app: app.clone(),
    };
    let updates = built(app, supervised, |installer| installer)?;
    Ok(Updating::new(updates, folder(app)?.join("diary.json"), Arc::new(now_millis), tell))
}

pub fn install_at_start(app: &AppHandle, hidden: bool, links: Vec<String>) -> SetUp<()> {
    let deadline = Instant::now() + AT_START;
    let automatic = Automatic::open(&folder(app)?);
    let updates = built(app, NoEngine { automatic }, |installer| AtStart { installer, hidden, links })?;
    if let Some(applied) = tauri::async_runtime::block_on(updates.install_at_start(deadline)) {
        eprintln!("update at the start {applied:?}");
    }
    Ok(())
}

fn eligible(update: &Update) -> bool {
    update.raw_json["platforms"].get(TARGET).is_some()
}

fn file(update: &Update) -> Option<String> {
    update
        .download_url
        .path_segments()?
        .next_back()
        .filter(|file| !file.is_empty())
        .map(str::to_owned)
}

pub fn is_full(error: &io::Error) -> bool {
    matches!(error.kind(), io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded)
}

fn offer(update: &Update) -> (&str, &str, &str) {
    (&update.version, update.download_url.as_str(), &update.signature)
}

pub fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn made(dir: &Path) -> io::Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    let parent = dir.parent().ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    made(parent)?;
    if let Err(error) = fs::create_dir(dir)
        && error.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(error);
    }
    synced(parent)
}

#[cfg(unix)]
fn synced(dir: &Path) -> io::Result<()> {
    File::open(dir)?.sync_all()
}

#[cfg(not(unix))]
fn synced(_: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(windows)]
fn published(staged: &Path, path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW};
    let wide = |path: &Path| path.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let (from, to) = (wide(staged), wide(path));
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn published(staged: &Path, path: &Path) -> io::Result<()> {
    fs::rename(staged, path)
}

pub fn durable(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    made(parent)?;
    let staged = path.with_extension("partial");
    let mut file = File::create(&staged)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    published(&staged, path)?;
    synced(parent)
}

#[cfg(test)]
pub mod tests {
    use super::{ATTEMPTS, Attempts, BYTES, Build, Cause, Checked, Host, Parts, Phase, RELEASE, STALL, Stage, TARGET, Updates, Waiting};
    use super::{Applied, Apply, Authorized, Automatic, Comeback, NoEngine, Refusal, Stop, Trust, configured, digest};
    use ownmcp_trust::{Download, Selected, StagedTarget, UpdaterKey};
    use semver::Version;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::mpsc::{Receiver, Sender, channel};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tauri::App;
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
    use tauri_plugin_updater::{Update, UpdaterExt};
    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const PACKAGE: &[u8] = include_bytes!("../tests/update/package-0.1.1.bin");
    const SIGNED: &str = include_str!("../tests/update/package-0.1.1.bin.sig");
    const UNVERSIONED: &str = include_str!("../tests/update/package-unversioned.bin.sig");
    const SECOND_KEY: &str = include_str!("../tests/update/second-key.pub");
    const SECOND_SIGNED: &str = include_str!("../tests/update/package-0.1.1.bin.second.sig");
    const REBUILT: &[u8] = include_bytes!("../tests/update/package-0.1.1-rebuilt.bin");
    const REBUILT_SIGNED: &str = include_str!("../tests/update/package-0.1.1-rebuilt.bin.second.sig");

    #[derive(Clone, Copy)]
    pub enum Reply {
        Offer {
            version: &'static str,
            signature: &'static str,
            path: &'static str,
        },
        Moved,
        Split,
        Dynamic,
        NoContent,
        Unavailable,
        Malformed,
        Stalled,
    }

    pub const OFFER: Reply = Reply::Offer {
        version: "0.1.1",
        signature: SIGNED,
        path: "/package",
    };

    type Hook = Box<dyn FnOnce() + Send>;

    pub struct Feed {
        reply: Mutex<Reply>,
        package: Mutex<Vec<u8>>,
        hook: Mutex<Option<Hook>>,
        downloads: AtomicU32,
        port: u16,
    }

    impl Feed {
        pub fn set(&self, reply: Reply) {
            *self.reply.lock().unwrap() = reply;
        }

        fn answer(&self, path: &str) -> Option<(&'static str, Vec<u8>)> {
            if path.starts_with("/package") {
                return Some(("200 OK", self.package.lock().unwrap().clone()));
            }
            if path != "/feed" {
                return Some(("404 Not Found", Vec::new()));
            }
            if let Some(hook) = self.hook.lock().unwrap().take() {
                hook();
            }
            let entry =
                |path: &str, signature: &str| serde_json::json!({ "url": format!("http://127.0.0.1:{}{path}", self.port), "signature": signature.trim() });
            let generic = TARGET.rsplit_once('-').map_or(TARGET, |(generic, _)| generic);
            let mut release = match *self.reply.lock().unwrap() {
                Reply::Offer { version, signature, path } => serde_json::json!({
                    "version": version,
                    "platforms": { TARGET: entry(path, signature), generic: entry(path, signature) },
                }),
                Reply::Moved => serde_json::json!({ "version": "0.1.1", "platforms": { generic: entry("/package", SIGNED) } }),
                Reply::Split => serde_json::json!({
                    "version": "0.1.1",
                    "platforms": { TARGET: entry("/package", SIGNED), generic: entry("/package-moved", SIGNED) },
                }),
                Reply::Dynamic => {
                    let mut release = entry("/package", SIGNED);
                    release["version"] = "0.1.1".into();
                    release
                }
                Reply::NoContent => return Some(("204 No Content", Vec::new())),
                Reply::Unavailable => return Some(("503 Service Unavailable", Vec::new())),
                Reply::Malformed => return Some(("200 OK", b"{\"version\":".to_vec())),
                Reply::Stalled => return None,
            };
            release["pub_date"] = "2026-12-09T00:00:00Z".into();
            Some(("200 OK", release.to_string().into_bytes()))
        }
    }

    async fn feed() -> Arc<Feed> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let feed = Arc::new(Feed {
            reply: Mutex::new(OFFER),
            package: Mutex::new(PACKAGE.to_vec()),
            hook: Mutex::new(None),
            downloads: AtomicU32::new(0),
            port: listener.local_addr().unwrap().port(),
        });
        let serving = feed.clone();
        tauri::async_runtime::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let feed = serving.clone();
                tauri::async_runtime::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0; 1024];
                    while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                        match stream.read(&mut buffer).await {
                            Ok(0) | Err(_) => return,
                            Ok(read) => request.extend_from_slice(&buffer[..read]),
                        }
                    }
                    let path = String::from_utf8_lossy(&request).split_whitespace().nth(1).unwrap_or_default().to_owned();
                    if path.starts_with("/package") {
                        feed.downloads.fetch_add(1, Ordering::SeqCst);
                    }
                    let Some((status, body)) = feed.answer(&path) else {
                        tokio::time::sleep(STALL * 6).await;
                        return;
                    };
                    let head = format!("HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                    let _ = stream.write_all(head.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                });
            }
        });
        feed
    }

    fn app() -> App<MockRuntime> {
        let shipped: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mut context = mock_context(noop_assets());
        context.config_mut().plugins.0.insert("updater".into(), shipped["plugins"]["updater"].clone());
        mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap()
    }

    fn built(app: &App<MockRuntime>, feed: &Feed) -> Build {
        let handle = app.handle().clone();
        let endpoint: tauri::Url = format!("http://127.0.0.1:{}/feed", feed.port).parse().unwrap();
        Box::new(move |pubkey| configured(handle.updater_builder().pubkey(pubkey).endpoints(vec![endpoint.clone()])?))
    }

    pub struct Mirror {
        feed: Arc<Feed>,
        dir: TempDir,
        key_id: Mutex<&'static str>,
        pubkey: Mutex<String>,
        withheld: Mutex<Option<Authorized>>,
        signed: Mutex<Vec<u8>>,
        listed: Arc<AtomicBool>,
        is_full: AtomicBool,
        downloads: AtomicU32,
    }

    impl Trust for Mirror {
        async fn key(&self) -> Authorized {
            if let Some(withheld) = self.withheld.lock().unwrap().clone() {
                return withheld;
            }
            Authorized::Key(UpdaterKey {
                key_id: (*self.key_id.lock().unwrap()).into(),
                pubkey: self.pubkey.lock().unwrap().clone(),
            })
        }

        async fn select(&self, _: &str, file: &str, _: &UpdaterKey, download: Download<'_>) -> Result<Selected, Refusal> {
            if !self.listed.load(Ordering::SeqCst) {
                return Err(Refusal::Unlisted);
            }
            let signed = self.signed.lock().unwrap().clone();
            let sha256 = digest(&signed);
            if download == Download::Never || download == Download::Unless(&sha256) {
                return Ok(Selected { sha256, staged: None });
            }
            if self.is_full.load(Ordering::SeqCst) {
                return Err(Refusal::Full);
            }
            self.downloads.fetch_add(1, Ordering::SeqCst);
            let Some(("200 OK", bytes)) = self.feed.answer(&format!("/{file}")) else {
                return Err(Refusal::Unreachable);
            };
            let path = self.dir.path().join(file);
            std::fs::write(&path, bytes).unwrap();
            let staged = StagedTarget {
                name: file.into(),
                path,
                length: signed.len() as u64,
                sha256: sha256.clone(),
            };
            Ok(Selected { sha256, staged: Some(staged) })
        }
    }

    fn scratch() -> TempDir {
        tempfile::Builder::new().prefix("ownmcp-update-").tempdir().unwrap()
    }

    pub struct Resumed(Arc<AtomicU32>);

    impl Drop for Resumed {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[derive(Default)]
    pub struct Engine {
        dir: PathBuf,
        refuse: bool,
        idle: Arc<AtomicBool>,
        stops: AtomicU32,
        resumes: Arc<AtomicU32>,
        receipted: Mutex<Vec<bool>>,
        gate: Option<(Sender<()>, Mutex<Receiver<()>>)>,
    }

    impl Engine {
        pub fn idling(idle: Arc<AtomicBool>) -> Self {
            Self { idle, ..Self::default() }
        }
    }

    impl Stop for Engine {
        type Held = Resumed;

        fn may_restart(&self) -> bool {
            self.idle.load(Ordering::SeqCst)
        }

        fn stop(&self) -> Option<Resumed> {
            let first = self.stops.fetch_add(1, Ordering::SeqCst) == 0;
            self.receipted.lock().unwrap().push(accepted(&self.dir) && self.dir.join(BYTES).exists());
            if let (true, Some((entered, release))) = (first, &self.gate) {
                entered.send(()).unwrap();
                release.lock().unwrap().recv_timeout(Duration::from_secs(10)).unwrap();
            }
            (!self.refuse).then(|| Resumed(self.resumes.clone()))
        }
    }

    #[derive(Default)]
    pub struct Native {
        pub fail: bool,
        pub applies: AtomicU32,
    }

    impl Apply for Native {
        fn apply(&self, _: &Update, _: &[u8], _: Cause) -> tauri_plugin_updater::Result<()> {
            self.applies.fetch_add(1, Ordering::SeqCst);
            if self.fail {
                Err(tauri_plugin_updater::Error::PackageInstallFailed)
            } else {
                Ok(())
            }
        }
    }

    fn stages(dir: &Path) -> Vec<Stage> {
        std::fs::read(dir.join(ATTEMPTS))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Attempts>(&bytes).ok())
            .map(|attempts| attempts.values().flatten().map(|attempt| attempt.stage).collect())
            .unwrap_or_default()
    }

    pub fn attempted(dir: &Path) -> usize {
        stages(dir).len()
    }

    fn accepted(dir: &Path) -> bool {
        stages(dir).last() == Some(&Stage::Accepted)
    }

    pub struct Rig {
        _app: App<MockRuntime>,
        pub feed: Arc<Feed>,
        pub dir: PathBuf,
        pub updates: Arc<Updates<Engine, Native, Mirror>>,
        pub hours: Arc<AtomicU64>,
        pub listed: Arc<AtomicBool>,
        _folder: TempDir,
    }

    impl Rig {
        fn stops(&self) -> u32 {
            self.updates.stop.stops.load(Ordering::SeqCst)
        }

        fn applies(&self) -> u32 {
            self.updates.apply.applies.load(Ordering::SeqCst)
        }

        fn kept(&self) -> bool {
            self.dir.join(RELEASE).exists() && self.dir.join(BYTES).exists()
        }

        fn downloads(&self) -> u32 {
            self.updates.trust.downloads.load(Ordering::SeqCst)
        }

        async fn check(&self) -> Checked {
            self.updates.check(|_| {}).await
        }

        async fn apply(&self) -> Applied {
            self.updates.apply(Cause::Person).await
        }
    }

    pub async fn rig(host: Host, engine: Engine, native: Native) -> Rig {
        let app = app();
        let feed = feed().await;
        let folder = scratch();
        let dir = folder.path().to_path_buf();
        let engine = Engine { dir: dir.clone(), ..engine };
        let shipped: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let listed = Arc::new(AtomicBool::new(true));
        let trust = Mirror {
            feed: feed.clone(),
            dir: scratch(),
            key_id: Mutex::new("BA7B8A4804B796C5"),
            pubkey: Mutex::new(shipped["plugins"]["updater"]["pubkey"].as_str().unwrap().into()),
            withheld: Mutex::new(None),
            signed: Mutex::new(PACKAGE.to_vec()),
            listed: listed.clone(),
            is_full: AtomicBool::new(false),
            downloads: AtomicU32::new(0),
        };
        let hours = Arc::new(AtomicU64::new(1_000_000));
        let clock = hours.clone();
        let updates = Arc::new(Updates::new(Parts {
            dir: dir.clone(),
            installed: Version::new(0, 1, 0),
            clock: Box::new(move || clock.load(Ordering::SeqCst) * 3_600_000),
            host,
            updater: built(&app, &feed),
            trust,
            stop: engine,
            apply: native,
        }));
        Rig {
            _app: app,
            feed,
            dir,
            updates,
            hours,
            listed,
            _folder: folder,
        }
    }

    async fn ready(host: Host, engine: Engine, native: Native) -> Rig {
        let rig = rig(host, engine, native).await;
        assert_eq!(rig.check().await, Checked::Ready { version: "0.1.1".into() });
        rig
    }

    fn broken(phase: Phase) -> Checked {
        Checked::Failed {
            version: "0.1.1".into(),
            phase,
        }
    }

    fn soon() -> tokio::time::Instant {
        tokio::time::Instant::now() + Duration::from_secs(5)
    }

    fn at_start() -> Cause {
        Cause::Start { deadline: soon() }
    }

    pub fn gated() -> (Engine, Receiver<()>, Sender<()>) {
        let (entered, waited) = channel();
        let (release, released) = channel();
        let engine = Engine {
            gate: Some((entered, Mutex::new(released))),
            ..Engine::default()
        };
        (engine, waited, release)
    }

    #[test]
    fn each_failure_names_its_phase_within_the_stall_limit_and_a_204_clears_the_candidate() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let mut outcomes = Vec::new();
            let mut stalled = Duration::ZERO;
            for reply in [
                Reply::Unavailable,
                Reply::Malformed,
                Reply::Stalled,
                Reply::Offer {
                    version: "0.1.1",
                    signature: SIGNED,
                    path: "/missing",
                },
            ] {
                rig.feed.set(reply);
                let started = Instant::now();
                outcomes.push((rig.check().await, rig.kept()));
                if matches!(reply, Reply::Stalled) {
                    stalled = started.elapsed();
                }
            }
            rig.feed.set(Reply::Offer {
                version: "0.1.1",
                signature: SIGNED,
                path: "/package-moved",
            });
            rig.feed.package.lock().unwrap()[0] ^= 1;
            outcomes.push((rig.check().await, rig.kept()));
            rig.feed.set(Reply::NoContent);
            outcomes.push((rig.check().await, rig.kept()));
            let failed = |phase| (broken(phase), true);
            assert_eq!(
                outcomes,
                [
                    (Checked::Unanswered, true),
                    (Checked::Unanswered, true),
                    (Checked::Unanswered, true),
                    failed(Phase::Download),
                    failed(Phase::Integrity),
                    (Checked::Current, false)
                ]
            );
            assert!(stalled < STALL * 2, "the stalled feed held the check for {stalled:?}");
        });
    }

    #[test]
    fn a_release_the_trust_store_does_not_select_is_neither_downloaded_nor_kept() {
        tauri::async_runtime::block_on(async {
            let rig = rig(Host::Nsis, Engine::default(), Native::default()).await;
            rig.updates.trust.listed.store(false, Ordering::SeqCst);
            let refused = (rig.check().await, rig.kept());
            rig.updates.trust.listed.store(true, Ordering::SeqCst);
            let selected = (rig.check().await, rig.kept());
            assert_eq!(
                (refused, selected, rig.feed.downloads.load(Ordering::SeqCst)),
                ((Checked::Unanswered, false), (Checked::Ready { version: "0.1.1".into() }, true), 0)
            );
        });
    }

    #[test]
    fn staged_bytes_that_differ_from_the_signed_target_are_not_kept() {
        tauri::async_runtime::block_on(async {
            let rig = rig(Host::Nsis, Engine::default(), Native::default()).await;
            let mut flipped = PACKAGE.to_vec();
            flipped[0] ^= 1;
            let mut outcomes = Vec::new();
            for signed in [PACKAGE[..PACKAGE.len() - 1].to_vec(), flipped, PACKAGE.to_vec()] {
                *rig.updates.trust.signed.lock().unwrap() = signed;
                outcomes.push((rig.check().await, rig.kept()));
            }
            let refused = (broken(Phase::Integrity), false);
            assert_eq!(outcomes, [refused.clone(), refused, (Checked::Ready { version: "0.1.1".into() }, true)]);
        });
    }

    #[test]
    fn a_candidate_whose_key_the_trust_store_no_longer_authorizes_is_discarded_before_any_stop() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            *rig.updates.trust.key_id.lock().unwrap() = "0807060504030201";
            assert_eq!((rig.apply().await, rig.kept(), rig.stops(), rig.applies()), (Applied::Untrusted, false, 0, 0));
        });
    }

    #[test]
    fn a_verified_key_withdrawal_discards_the_candidate_and_an_unverified_store_keeps_it() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let mut outcomes = Vec::new();
            for withheld in [Authorized::Unverified, Authorized::Withdrawn] {
                *rig.updates.trust.withheld.lock().unwrap() = Some(withheld);
                outcomes.push((rig.apply().await, rig.kept()));
            }
            assert_eq!(
                (outcomes, rig.stops(), rig.applies()),
                (vec![(Applied::Deferred, true), (Applied::Untrusted, false)], 0, 0)
            );
        });
    }

    #[test]
    fn a_signed_candidate_other_than_the_selected_target_stops_no_engine() {
        tauri::async_runtime::block_on(async {
            let rig = rig(Host::Nsis, Engine::default(), Native::default()).await;
            *rig.updates.trust.pubkey.lock().unwrap() = SECOND_KEY.trim().into();
            let stage = |package: &[u8], signature: &'static str| {
                rig.feed.set(Reply::Offer {
                    version: "0.1.1",
                    signature,
                    path: "/package",
                });
                *rig.feed.package.lock().unwrap() = package.to_vec();
                *rig.updates.trust.signed.lock().unwrap() = package.to_vec();
            };
            stage(REBUILT, REBUILT_SIGNED);
            assert_eq!(rig.check().await, Checked::Ready { version: "0.1.1".into() });
            let rebuilt = [RELEASE, BYTES].map(|file| std::fs::read(rig.dir.join(file)).unwrap());
            stage(PACKAGE, SECOND_SIGNED);
            assert_eq!(rig.check().await, Checked::Ready { version: "0.1.1".into() });
            for (file, bytes) in [RELEASE, BYTES].into_iter().zip(rebuilt) {
                std::fs::write(rig.dir.join(file), bytes).unwrap();
            }
            stage(REBUILT, REBUILT_SIGNED);
            assert_eq!((rig.apply().await, rig.kept(), rig.stops(), rig.applies()), (Applied::Damaged, false, 0, 0));
        });
    }

    #[test]
    fn a_feed_version_the_package_signature_does_not_carry_is_refused() {
        tauri::async_runtime::block_on(async {
            let rig = rig(Host::Nsis, Engine::default(), Native::default()).await;
            let mut outcomes = Vec::new();
            for signature in [UNVERSIONED, SIGNED] {
                rig.feed.set(Reply::Offer {
                    version: "0.1.2",
                    signature,
                    path: "/package",
                });
                outcomes.push((rig.check().await, rig.kept()));
            }
            let refused = Checked::Failed {
                version: "0.1.2".into(),
                phase: Phase::Integrity,
            };
            assert_eq!(outcomes, [(refused.clone(), false), (refused, false)]);
        });
    }

    #[test]
    fn a_matching_fresh_offer_records_the_receipt_and_hands_off_once() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let outcome = rig.apply().await;
            assert_eq!(
                (
                    outcome,
                    rig.stops(),
                    rig.applies(),
                    rig.updates.stop.receipted.lock().unwrap().clone(),
                    stages(&rig.dir)
                ),
                (Applied::HandedOff, 1, 1, vec![true], vec![Stage::HandedOff])
            );
        });
    }

    #[test]
    fn a_damaged_or_old_candidate_stops_no_engine() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let mut damaged = std::fs::read(rig.dir.join(BYTES)).unwrap();
            damaged[0] ^= 1;
            std::fs::write(rig.dir.join(BYTES), damaged).unwrap();
            let first = (rig.apply().await, rig.kept());
            assert_eq!(rig.check().await, Checked::Ready { version: "0.1.1".into() });
            let mut release: serde_json::Value = serde_json::from_slice(&std::fs::read(rig.dir.join(RELEASE)).unwrap()).unwrap();
            release["version"] = "0.1.0".into();
            std::fs::write(rig.dir.join(RELEASE), release.to_string()).unwrap();
            let second = (rig.apply().await, rig.kept());
            assert_eq!(
                (first, second, rig.stops(), rig.applies()),
                ((Applied::Damaged, false), (Applied::NoCandidate, false), 0, 0)
            );
        });
    }

    #[test]
    fn the_fresh_check_decides_before_any_stop() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let mut outcomes = Vec::new();
            for reply in [Reply::Unavailable, Reply::Malformed, Reply::Stalled, Reply::NoContent] {
                rig.feed.set(reply);
                outcomes.push((rig.apply().await, rig.kept()));
            }
            rig.feed.set(OFFER);
            assert_eq!(rig.check().await, Checked::Ready { version: "0.1.1".into() });
            rig.feed.set(Reply::Offer {
                version: "0.1.1",
                signature: SIGNED,
                path: "/package-moved",
            });
            outcomes.push((rig.apply().await, rig.kept()));
            assert_eq!(
                (outcomes, rig.stops()),
                (
                    vec![
                        (Applied::Deferred, true),
                        (Applied::Deferred, true),
                        (Applied::Deferred, true),
                        (Applied::Withdrawn, false),
                        (Applied::Changed, false)
                    ],
                    0
                )
            );
        });
    }

    #[test]
    fn only_the_exact_target_entry_counts() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let mut refused = Vec::new();
            for reply in [Reply::Moved, Reply::Dynamic] {
                rig.feed.set(reply);
                let applied = rig.apply().await;
                refused.push((applied, rig.kept(), rig.check().await, rig.stops()));
            }
            rig.feed.set(Reply::Split);
            let split = rig.apply().await;
            let ineligible = (Applied::Deferred, true, Checked::Unanswered, 0);
            assert_eq!((refused, split, rig.applies()), (vec![ineligible.clone(), ineligible], Applied::HandedOff, 1));
        });
    }

    #[test]
    fn a_refused_stop_starts_no_installer_and_a_failed_apply_resumes_once() {
        tauri::async_runtime::block_on(async {
            let refused = ready(
                Host::Nsis,
                Engine {
                    refuse: true,
                    ..Engine::default()
                },
                Native::default(),
            )
            .await;
            let failed = ready(
                Host::Nsis,
                Engine::default(),
                Native {
                    fail: true,
                    ..Native::default()
                },
            )
            .await;
            assert_eq!(
                (
                    refused.apply().await,
                    refused.applies(),
                    refused.kept(),
                    failed.apply().await,
                    failed.updates.stop.resumes.load(Ordering::SeqCst),
                ),
                (Applied::StopRefused, 0, true, Applied::ApplyFailed, 1)
            );
        });
    }

    #[test]
    fn work_that_begins_while_an_idle_restart_asks_the_feed_keeps_the_engine_and_leaves_no_receipt() {
        tauri::async_runtime::block_on(async {
            let idle = Arc::new(AtomicBool::new(true));
            let engine = Engine {
                idle: idle.clone(),
                ..Engine::default()
            };
            let rig = ready(Host::Nsis, engine, Native::default()).await;
            let calls = idle.clone();
            *rig.feed.hook.lock().unwrap() = Some(Box::new(move || calls.store(false, Ordering::SeqCst)));
            let kept = (rig.updates.apply(Cause::Idle).await, rig.kept(), rig.stops(), stages(&rig.dir));
            let person = rig.apply().await;
            assert_eq!((kept, person), ((Applied::Busy, true, 0, Vec::new()), Applied::HandedOff));
        });
    }

    #[test]
    fn a_check_and_a_second_apply_wait_for_the_running_one() {
        tauri::async_runtime::block_on(async {
            let (engine, waited, release) = gated();
            let rig = ready(Host::Nsis, engine, Native::default()).await;
            let updates = rig.updates.clone();
            let first = std::thread::spawn(move || tauri::async_runtime::block_on(updates.apply(Cause::Person)));
            waited.recv_timeout(Duration::from_secs(10)).unwrap();
            let late = Cause::Start {
                deadline: tokio::time::Instant::now() + Duration::from_millis(100),
            };
            let waiting = tokio::time::timeout(Duration::from_millis(100), rig.check()).await.is_err();
            let second = rig.updates.apply(late).await;
            release.send(()).unwrap();
            assert_eq!(
                (first.join().unwrap(), waiting, second, rig.applies()),
                (Applied::HandedOff, true, Applied::Deferred, 1)
            );
        });
    }

    #[test]
    fn a_package_that_is_already_here_is_downloaded_once_and_a_damaged_one_again() {
        tauri::async_runtime::block_on(async {
            let rig = rig(Host::Nsis, Engine::default(), Native::default()).await;
            let mut seen = Vec::new();
            for damaged in [false, false, true] {
                if damaged {
                    std::fs::write(rig.dir.join(BYTES), b"damaged").unwrap();
                }
                let mut told = Vec::new();
                let checked = rig.updates.check(|version| told.push(version.to_owned())).await;
                seen.push((checked, told, rig.downloads()));
            }
            let ready = |told: &[&str], downloads| {
                let told = told.iter().map(|version| (*version).to_owned()).collect::<Vec<_>>();
                (Checked::Ready { version: "0.1.1".into() }, told, downloads)
            };
            assert_eq!(seen, [ready(&["0.1.1"], 1), ready(&[], 1), ready(&["0.1.1"], 2)]);
        });
    }

    #[test]
    fn a_full_disk_is_told_apart_from_a_damaged_package() {
        tauri::async_runtime::block_on(async {
            let rig = rig(Host::Nsis, Engine::default(), Native::default()).await;
            rig.updates.trust.is_full.store(true, Ordering::SeqCst);
            assert_eq!((rig.check().await, rig.kept()), (broken(Phase::Space), false));
        });
    }

    #[test]
    fn a_package_the_signed_list_no_longer_names_stops_no_engine() {
        tauri::async_runtime::block_on(async {
            let delisted = ready(Host::Nsis, Engine::default(), Native::default()).await;
            delisted.updates.trust.listed.store(false, Ordering::SeqCst);
            let replaced = ready(Host::Nsis, Engine::default(), Native::default()).await;
            *replaced.updates.trust.signed.lock().unwrap() = REBUILT.to_vec();
            assert_eq!(
                (
                    delisted.apply().await,
                    delisted.kept(),
                    delisted.stops(),
                    replaced.apply().await,
                    replaced.kept(),
                    replaced.stops()
                ),
                (Applied::Withdrawn, false, 0, Applied::Changed, false, 0)
            );
        });
    }

    #[test]
    fn a_package_starts_by_itself_twice_a_day_apart_and_a_person_can_go_on() {
        tauri::async_runtime::block_on(async {
            let failing = Native {
                fail: true,
                ..Native::default()
            };
            let rig = ready(Host::Nsis, Engine::default(), failing).await;
            let mut started = Vec::new();
            for hours in [0, 23, 1, 24, 240] {
                rig.hours.fetch_add(hours, Ordering::SeqCst);
                started.push(rig.updates.starts_by_itself());
                if started.last() == Some(&true) {
                    assert_eq!(rig.updates.apply(at_start()).await, Applied::ApplyFailed);
                }
            }
            assert_eq!((started, rig.applies()), (vec![true, false, true, false, false], 2));
            assert_eq!((rig.apply().await, rig.applies()), (Applied::ApplyFailed, 3));
        });
    }

    #[test]
    fn a_start_asks_the_switch() {
        let dir = scratch();
        let start = || NoEngine {
            automatic: Automatic::open(dir.path()),
        };
        let fresh = start().may_restart();
        start().automatic.set(false).unwrap();
        assert_eq!((fresh, start().may_restart()), (true, false));
    }

    #[test]
    fn while_the_switch_is_off_a_start_leaves_the_package_to_a_click() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let started = rig.updates.install_at_start(soon()).await;
            assert_eq!((started, rig.kept(), stages(&rig.dir)), (None, true, Vec::new()));
            assert_eq!((rig.apply().await, rig.applies()), (Applied::HandedOff, 1));
        });
    }

    #[test]
    fn while_the_switch_is_off_an_interrupted_install_waits_for_a_click() {
        tauri::async_runtime::block_on(async {
            let on = Arc::new(AtomicBool::new(true));
            let rig = ready(Host::Nsis, Engine::idling(on.clone()), Native::default()).await;
            let begun = rig.updates.install_at_start(soon()).await;
            on.store(false, Ordering::SeqCst);
            rig.hours.fetch_add(24, Ordering::SeqCst);
            let again = rig.updates.install_at_start(soon()).await;
            assert_eq!((begun, again, rig.kept(), rig.applies()), (Some(Applied::HandedOff), None, true, 1));
            assert_eq!((rig.apply().await, rig.applies()), (Applied::HandedOff, 2));
        });
    }

    #[test]
    fn a_package_that_comes_back_after_another_one_gets_no_further_attempts() {
        tauri::async_runtime::block_on(async {
            let failing = Native {
                fail: true,
                ..Native::default()
            };
            let rig = rig(Host::Nsis, Engine::default(), failing).await;
            *rig.updates.trust.pubkey.lock().unwrap() = SECOND_KEY.trim().into();
            let mut started = Vec::new();
            for (package, signature) in [(PACKAGE, SECOND_SIGNED), (REBUILT, REBUILT_SIGNED), (PACKAGE, SECOND_SIGNED)] {
                rig.feed.set(Reply::Offer {
                    version: "0.1.1",
                    signature,
                    path: "/package",
                });
                *rig.feed.package.lock().unwrap() = package.to_vec();
                *rig.updates.trust.signed.lock().unwrap() = package.to_vec();
                assert_eq!(rig.check().await, Checked::Ready { version: "0.1.1".into() });
                for _ in 0..3 {
                    rig.hours.fetch_add(24, Ordering::SeqCst);
                    started.push(rig.updates.starts_by_itself());
                    if started.last() == Some(&true) {
                        assert_eq!(rig.updates.apply(at_start()).await, Applied::ApplyFailed);
                    }
                }
            }
            assert_eq!(started, [true, true, false, true, true, false, false, false, false]);
        });
    }

    #[test]
    fn clicks_hold_the_next_start_back_for_a_day_and_use_up_none_of_its_attempts() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            assert_eq!([rig.apply().await, rig.apply().await], [Applied::HandedOff; 2]);
            let at_once = rig.updates.starts_by_itself();
            rig.hours.fetch_add(24, Ordering::SeqCst);
            assert_eq!((at_once, rig.updates.starts_by_itself()), (false, true));
        });
    }

    #[test]
    fn an_attempt_without_an_answer_in_time_changes_nothing_and_does_not_count() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            rig.feed.set(Reply::Stalled);
            let started = Instant::now();
            let deadline = tokio::time::Instant::now() + Duration::from_millis(300);
            let applied = rig.updates.apply(Cause::Start { deadline }).await;
            assert_eq!(
                (applied, rig.kept(), rig.stops(), stages(&rig.dir), rig.updates.starts_by_itself()),
                (Applied::Deferred, true, 0, Vec::new(), true)
            );
            assert!(started.elapsed() < STALL, "the start waited {:?}", started.elapsed());
        });
    }

    #[test]
    fn what_waits_is_newer_than_the_installed_version_and_tells_whether_it_failed() {
        tauri::async_runtime::block_on(async {
            let mut rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let waiting = |failed| {
                Some(Waiting {
                    version: "0.1.1".into(),
                    failed,
                })
            };
            assert_eq!(rig.updates.waiting(), waiting(false));
            assert_eq!(rig.apply().await, Applied::HandedOff);
            assert_eq!(rig.updates.waiting(), waiting(true));
            let now = rig.hours.load(Ordering::SeqCst) * 3_600_000;
            let left = |from: &str| {
                let comeback = Comeback {
                    from: from.into(),
                    at: now,
                    ..Comeback::default()
                };
                comeback.leave(&rig.dir).unwrap();
                rig.updates.waiting()
            };
            assert_eq!([left("0.1.0"), left("0.0.9")], [waiting(false), waiting(true)]);
            Arc::get_mut(&mut rig.updates).unwrap().installed = Version::new(0, 1, 1);
            assert_eq!((rig.updates.waiting(), rig.kept(), stages(&rig.dir)), (None, false, Vec::new()));
        });
    }

    #[test]
    fn a_system_that_needs_a_person_names_the_signed_version_and_downloads_nothing() {
        tauri::async_runtime::block_on(async {
            let rig = rig(Host::Deb, Engine::default(), Native::default()).await;
            let found = rig.check().await;
            rig.updates.trust.listed.store(false, Ordering::SeqCst);
            assert_eq!(
                (found, rig.check().await, rig.downloads(), rig.kept(), rig.apply().await, rig.stops()),
                (
                    Checked::ByHand { version: "0.1.1".into() },
                    Checked::Unanswered,
                    0,
                    false,
                    Applied::Unavailable,
                    0
                )
            );
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_bundle_in_a_folder_the_user_cannot_write_is_unavailable_before_the_stop() {
        use std::fs::Permissions;
        use std::os::unix::fs::PermissionsExt;
        tauri::async_runtime::block_on(async {
            let folder = scratch();
            let bundle = folder.path().join("OwnMCP.app");
            std::fs::create_dir_all(&bundle).unwrap();
            let rig = ready(Host::Bundle(bundle), Engine::default(), Native::default()).await;
            std::fs::set_permissions(&folder, Permissions::from_mode(0o555)).unwrap();
            let locked = rig.apply().await;
            std::fs::set_permissions(&folder, Permissions::from_mode(0o755)).unwrap();
            let locking = folder.path().to_path_buf();
            *rig.feed.hook.lock().unwrap() = Some(Box::new(move || std::fs::set_permissions(&locking, Permissions::from_mode(0o555)).unwrap()));
            let late = rig.apply().await;
            let stops = rig.stops();
            std::fs::set_permissions(&folder, Permissions::from_mode(0o755)).unwrap();
            let open = rig.apply().await;
            assert_eq!(
                (locked, late, stops, open, rig.applies()),
                (Applied::Unavailable, Applied::Unavailable, 0, Applied::HandedOff, 1)
            );
        });
    }
}
