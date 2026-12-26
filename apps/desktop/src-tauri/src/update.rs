use crate::releases::Releases;
use ownmcp_supervisor::{Paused, Supervisor};
use ownmcp_trust::{StagedTarget, UpdaterKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, Updater, UpdaterBuilder, UpdaterExt};
use tokio::sync::Mutex;

pub const TARGET: &str = if cfg!(target_os = "macos") {
    "darwin-aarch64-app"
} else if cfg!(windows) {
    "windows-x86_64-nsis"
} else {
    "linux-x86_64-deb"
};

pub const STALL: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Feed,
    Download,
    Integrity,
    Store,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum Checked {
    Current,
    Candidate { version: String },
    Failed { phase: Phase },
    Busy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum Applied {
    NoCandidate,
    Damaged,
    Unavailable,
    Withdrawn,
    Changed,
    Deferred,
    Busy,
    Conflict,
    Untrusted,
    StopRefused,
    HandedOff,
    ApplyFailed,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
pub struct AttemptId(String);

impl TryFrom<String> for AttemptId {
    type Error = &'static str;

    fn try_from(id: String) -> Result<AttemptId, &'static str> {
        let allowed = |byte: u8| byte.is_ascii_alphanumeric() || b"._-".contains(&byte);
        if (1..=64).contains(&id.len()) && !id.starts_with('.') && id.bytes().all(allowed) {
            Ok(AttemptId(id))
        } else {
            Err("an attempt ID holds 1 to 64 letters, digits, dots, dashes or underscores and starts with no dot")
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Stage {
    Accepted,
    StopRefused,
    HandedOff,
    ApplyFailed,
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    attempt: String,
    version: String,
    target: String,
    release: serde_json::Value,
    digest: String,
    stage: Stage,
}

enum Recall {
    Done(Applied),
    Pending(Receipt),
    New,
}

pub trait Stop: Send + Sync {
    type Held: Send;
    fn stop(&self) -> Option<Self::Held>;
}

pub trait Apply: Send + Sync {
    fn apply(&self, update: &Update, bytes: &[u8]) -> tauri_plugin_updater::Result<()>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Unreachable,
    Refused,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Authorized {
    Key(UpdaterKey),
    Withdrawn,
    Unverified,
}

pub trait Trust: Send + Sync {
    fn key(&self) -> impl Future<Output = Authorized> + Send;
    fn select(&self, version: &str, file: &str, key: &UpdaterKey) -> impl Future<Output = Result<StagedTarget, Refusal>> + Send;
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
    host: Host,
    updater: Build,
    trust: T,
    stop: S,
    apply: A,
    slot: Mutex<()>,
}

const RELEASE: &str = "candidate.json";
const BYTES: &str = "candidate.bin";
const KEY: &str = "candidate.key";
const DIGEST: &str = "candidate.sha256";
const ATTEMPTS: &str = "attempts";

impl<S: Stop, A: Apply, T: Trust> Updates<S, A, T> {
    pub fn new(dir: PathBuf, host: Host, updater: Build, trust: T, stop: S, apply: A) -> Updates<S, A, T> {
        Updates {
            dir,
            host,
            updater,
            trust,
            stop,
            apply,
            slot: Mutex::new(()),
        }
    }

    pub async fn check(&self) -> Checked {
        let Ok(_slot) = self.slot.try_lock() else {
            return Checked::Busy;
        };
        let Authorized::Key(key) = self.trust.key().await else {
            return Checked::Failed { phase: Phase::Feed };
        };
        let Ok(updater) = (self.updater)(&key.pubkey) else {
            return Checked::Failed { phase: Phase::Feed };
        };
        let update = match updater.check().await {
            Ok(Some(update)) if eligible(&update) => update,
            Ok(None) => {
                self.clear();
                return Checked::Current;
            }
            Ok(Some(_)) | Err(_) => return Checked::Failed { phase: Phase::Feed },
        };
        let Some(file) = update
            .download_url
            .path_segments()
            .and_then(|mut segments| segments.next_back())
            .filter(|file| !file.is_empty())
        else {
            return Checked::Failed { phase: Phase::Feed };
        };
        let staged = match self.trust.select(&update.version, file, &key).await {
            Ok(staged) => staged,
            Err(Refusal::Unreachable) => return Checked::Failed { phase: Phase::Download },
            Err(Refusal::Refused) => return Checked::Failed { phase: Phase::Integrity },
        };
        let read = fs::read(&staged.path);
        let _ = fs::remove_file(&staged.path);
        let Ok(bytes) = read else {
            return Checked::Failed { phase: Phase::Store };
        };
        if bytes.len() as u64 != staged.length || digest(&bytes) != staged.sha256 || update.verify(&bytes).is_err() {
            return Checked::Failed { phase: Phase::Integrity };
        }
        match self.keep(&update, &bytes, &staged.sha256, &key.key_id) {
            Ok(()) => Checked::Candidate { version: update.version },
            Err(_) => Checked::Failed { phase: Phase::Store },
        }
    }

    pub async fn apply(&self, attempt: AttemptId, version: &str) -> Applied {
        let version = version.trim().trim_start_matches('v');
        let _slot = match self.recall(&attempt, version) {
            Recall::Done(applied) => return applied,
            Recall::Pending(_) => self.slot.lock().await,
            Recall::New => match self.slot.try_lock() {
                Ok(slot) => slot,
                Err(_) => return Applied::Busy,
            },
        };
        match self.recall(&attempt, version) {
            Recall::Done(applied) => applied,
            Recall::Pending(receipt) => self.attempt(attempt, version, Some(receipt)).await,
            Recall::New => self.attempt(attempt, version, None).await,
        }
    }

    pub async fn resume(&self) -> Option<Applied> {
        let (current, bytes) = self.candidate()?;
        let digest = digest(&bytes);
        let mut paths: Vec<PathBuf> = fs::read_dir(self.dir.join(ATTEMPTS))
            .ok()?
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "json"))
            .collect();
        paths.sort();
        let pending = paths
            .iter()
            .filter_map(|path| serde_json::from_slice::<Receipt>(&fs::read(path).ok()?).ok())
            .find(|receipt| receipt.stage == Stage::Accepted && receipt.digest == digest && receipt.release == current)?;
        let attempt = AttemptId::try_from(pending.attempt).ok()?;
        Some(self.apply(attempt, &pending.version).await)
    }

    fn recall(&self, attempt: &AttemptId, version: &str) -> Recall {
        let Some(receipt) = self.receipt(attempt) else {
            return Recall::New;
        };
        if receipt.attempt != attempt.0 || receipt.version != version {
            return Recall::Done(Applied::Conflict);
        }
        match receipt.stage {
            Stage::Accepted => Recall::Pending(receipt),
            Stage::StopRefused => Recall::Done(Applied::StopRefused),
            Stage::HandedOff => Recall::Done(Applied::HandedOff),
            Stage::ApplyFailed => Recall::Done(Applied::ApplyFailed),
        }
    }

    async fn attempt(&self, attempt: AttemptId, version: &str, pending: Option<Receipt>) -> Applied {
        if !self.host.unattended() {
            return Applied::Unavailable;
        }
        let Some((current, bytes)) = self.candidate() else {
            return Applied::NoCandidate;
        };
        let digest = digest(&bytes);
        let release = match pending {
            Some(receipt) if receipt.digest != digest => return Applied::Conflict,
            Some(receipt) => receipt.release,
            None => current,
        };
        if fs::read_to_string(self.dir.join(DIGEST)).ok().as_deref() != Some(digest.as_str()) {
            self.clear();
            return Applied::Damaged;
        }
        let key = match self.trust.key().await {
            Authorized::Key(key) => key,
            Authorized::Withdrawn => {
                self.clear();
                return Applied::Untrusted;
            }
            Authorized::Unverified => return Applied::Deferred,
        };
        if fs::read_to_string(self.dir.join(KEY)).ok().as_deref() != Some(key.key_id.as_str()) {
            self.clear();
            return Applied::Untrusted;
        }
        let Ok(updater) = (self.updater)(&key.pubkey) else {
            return Applied::Deferred;
        };
        let cached = match updater.restore_update(release.clone()) {
            Ok(Some(update)) if eligible(&update) && update.verify(&bytes).is_ok() => update,
            Ok(None) => {
                self.clear();
                return Applied::NoCandidate;
            }
            Ok(Some(_)) | Err(_) => {
                self.clear();
                return Applied::Damaged;
            }
        };
        if cached.version != version {
            return Applied::NoCandidate;
        }
        let fresh = match updater.check().await {
            Ok(Some(fresh)) if eligible(&fresh) => fresh,
            Ok(None) => {
                self.clear();
                return Applied::Withdrawn;
            }
            Ok(Some(_)) | Err(_) => return Applied::Deferred,
        };
        if offer(&fresh) != offer(&cached) {
            self.clear();
            return Applied::Changed;
        }
        if !self.host.unattended() {
            return Applied::Unavailable;
        }
        let mut receipt = Receipt {
            attempt: attempt.0,
            version: version.to_owned(),
            target: cached.target.clone(),
            release,
            digest,
            stage: Stage::Accepted,
        };
        if self.record(&receipt).is_err() {
            return Applied::Deferred;
        }
        let Some(held) = self.stop.stop() else {
            receipt.stage = Stage::StopRefused;
            let _ = self.record(&receipt);
            return Applied::StopRefused;
        };
        receipt.stage = Stage::HandedOff;
        if self.record(&receipt).is_err() {
            drop(held);
            return Applied::Deferred;
        }
        match self.apply.apply(&cached, &bytes) {
            Ok(()) => Applied::HandedOff,
            Err(_) => {
                receipt.stage = Stage::ApplyFailed;
                let _ = self.record(&receipt);
                drop(held);
                Applied::ApplyFailed
            }
        }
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

    fn receipt_path(&self, attempt: &str) -> PathBuf {
        self.dir.join(ATTEMPTS).join(format!("{}.json", attempt.to_ascii_lowercase()))
    }

    fn receipt(&self, attempt: &AttemptId) -> Option<Receipt> {
        serde_json::from_slice(&fs::read(self.receipt_path(&attempt.0)).ok()?).ok()
    }

    fn record(&self, receipt: &Receipt) -> io::Result<()> {
        durable(&self.receipt_path(&receipt.attempt), &serde_json::to_vec(receipt)?)
    }
}

pub struct Supervised(pub Supervisor);

impl Stop for Supervised {
    type Held = Paused;

    fn stop(&self) -> Option<Paused> {
        self.0.pause().ok()
    }
}

pub struct Installer(pub AppHandle);

impl Apply for Installer {
    fn apply(&self, update: &Update, bytes: &[u8]) -> tauri_plugin_updater::Result<()> {
        update.install(bytes)?;
        self.0.restart()
    }
}

pub type Shell = Updates<Supervised, Installer, Releases>;

pub fn shell(app: &AppHandle, supervisor: Supervisor) -> Result<Shell, Box<dyn std::error::Error>> {
    let handle = app.clone();
    let updater: Build = Box::new(move |pubkey| configured(handle.updater_builder().pubkey(pubkey)));
    let dir = app.path().app_data_dir()?.join("update");
    let trust = Releases::new(dir.join("trust"), app.package_info().version.clone());
    Ok(Updates::new(
        dir,
        Host::current()?,
        updater,
        trust,
        Supervised(supervisor),
        Installer(app.clone()),
    ))
}

fn eligible(update: &Update) -> bool {
    update.raw_json["platforms"].get(TARGET).is_some()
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

fn durable(path: &Path, bytes: &[u8]) -> io::Result<()> {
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
mod tests {
    use super::{ATTEMPTS, AttemptId, BYTES, Build, Checked, Host, Phase, RELEASE, Receipt, STALL, Stage, TARGET, Updates};
    use super::{Applied, Apply, Authorized, Refusal, Stop, Trust, configured, digest};
    use ownmcp_trust::{StagedTarget, UpdaterKey};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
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
    enum Reply {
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

    const OFFER: Reply = Reply::Offer {
        version: "0.1.1",
        signature: SIGNED,
        path: "/package",
    };

    type Hook = Box<dyn FnOnce() + Send>;

    struct Feed {
        reply: Mutex<Reply>,
        package: Mutex<Vec<u8>>,
        hook: Mutex<Option<Hook>>,
        downloads: AtomicU32,
        port: u16,
    }

    impl Feed {
        fn set(&self, reply: Reply) {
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

    struct Mirror {
        feed: Arc<Feed>,
        dir: TempDir,
        key_id: Mutex<&'static str>,
        pubkey: Mutex<String>,
        withheld: Mutex<Option<Authorized>>,
        signed: Mutex<Vec<u8>>,
        listed: AtomicBool,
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

        async fn select(&self, _: &str, file: &str, _: &UpdaterKey) -> Result<StagedTarget, Refusal> {
            if !self.listed.load(Ordering::SeqCst) {
                return Err(Refusal::Refused);
            }
            let Some(("200 OK", bytes)) = self.feed.answer(&format!("/{file}")) else {
                return Err(Refusal::Unreachable);
            };
            let path = self.dir.path().join(file);
            std::fs::write(&path, bytes).unwrap();
            let signed = self.signed.lock().unwrap().clone();
            Ok(StagedTarget {
                name: file.into(),
                path,
                length: signed.len() as u64,
                sha256: digest(&signed),
            })
        }
    }

    fn scratch() -> TempDir {
        tempfile::Builder::new().prefix("ownmcp-update-").tempdir().unwrap()
    }

    struct Resumed(Arc<AtomicU32>);

    impl Drop for Resumed {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[derive(Default)]
    struct Engine {
        dir: PathBuf,
        refuse: bool,
        stops: AtomicU32,
        resumes: Arc<AtomicU32>,
        receipted: Mutex<Vec<bool>>,
        gate: Option<(Sender<()>, Mutex<Receiver<()>>)>,
    }

    impl Stop for Engine {
        type Held = Resumed;

        fn stop(&self) -> Option<Resumed> {
            let first = self.stops.fetch_add(1, Ordering::SeqCst) == 0;
            self.receipted.lock().unwrap().push(accepted(&self.dir) && self.dir.join(BYTES).exists());
            if let (true, Some((entered, release))) = (first, &self.gate) {
                entered.send(()).unwrap();
                release.lock().unwrap().recv().unwrap();
            }
            (!self.refuse).then(|| Resumed(self.resumes.clone()))
        }
    }

    #[derive(Default)]
    struct Native {
        fail: bool,
        applies: AtomicU32,
    }

    impl Apply for Native {
        fn apply(&self, _: &Update, _: &[u8]) -> tauri_plugin_updater::Result<()> {
            self.applies.fetch_add(1, Ordering::SeqCst);
            if self.fail {
                Err(tauri_plugin_updater::Error::PackageInstallFailed)
            } else {
                Ok(())
            }
        }
    }

    fn accepted(dir: &Path) -> bool {
        std::fs::read_dir(dir.join(ATTEMPTS)).is_ok_and(|entries| {
            entries.filter_map(Result::ok).any(|entry| {
                std::fs::read(entry.path())
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Receipt>(&bytes).ok())
                    .is_some_and(|receipt| receipt.stage == Stage::Accepted)
            })
        })
    }

    struct Rig {
        _app: App<MockRuntime>,
        feed: Arc<Feed>,
        dir: PathBuf,
        updates: Arc<Updates<Engine, Native, Mirror>>,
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

        fn pending(&self, file: &str, change: impl FnOnce(&mut Receipt)) {
            let mut receipt = Receipt {
                attempt: file.split('.').next().unwrap().into(),
                version: "0.1.1".into(),
                target: TARGET.into(),
                release: serde_json::from_slice(&std::fs::read(self.dir.join(RELEASE)).unwrap()).unwrap(),
                digest: digest(PACKAGE),
                stage: Stage::Accepted,
            };
            change(&mut receipt);
            std::fs::create_dir_all(self.dir.join(ATTEMPTS)).unwrap();
            std::fs::write(self.dir.join(ATTEMPTS).join(file), serde_json::to_vec(&receipt).unwrap()).unwrap();
        }
    }

    async fn rig(host: Host, engine: Engine, native: Native) -> Rig {
        let app = app();
        let feed = feed().await;
        let folder = scratch();
        let dir = folder.path().to_path_buf();
        let engine = Engine { dir: dir.clone(), ..engine };
        let shipped: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let trust = Mirror {
            feed: feed.clone(),
            dir: scratch(),
            key_id: Mutex::new("BA7B8A4804B796C5"),
            pubkey: Mutex::new(shipped["plugins"]["updater"]["pubkey"].as_str().unwrap().into()),
            withheld: Mutex::new(None),
            signed: Mutex::new(PACKAGE.to_vec()),
            listed: AtomicBool::new(true),
        };
        let updates = Arc::new(Updates::new(dir.clone(), host, built(&app, &feed), trust, engine, native));
        Rig {
            _app: app,
            feed,
            dir,
            updates,
            _folder: folder,
        }
    }

    async fn ready(host: Host, engine: Engine, native: Native) -> Rig {
        let rig = rig(host, engine, native).await;
        assert_eq!(rig.updates.check().await, Checked::Candidate { version: "0.1.1".into() });
        rig
    }

    fn id(id: &str) -> AttemptId {
        AttemptId::try_from(id.to_owned()).unwrap()
    }

    fn gated() -> (Engine, Receiver<()>, Sender<()>) {
        let (entered, waited) = channel();
        let (release, released) = channel();
        let engine = Engine {
            gate: Some((entered, Mutex::new(released))),
            ..Engine::default()
        };
        (engine, waited, release)
    }

    #[test]
    fn each_feed_failure_names_its_phase_within_the_stall_limit_and_a_204_clears_the_candidate() {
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
                outcomes.push((rig.updates.check().await, rig.kept()));
                if matches!(reply, Reply::Stalled) {
                    stalled = started.elapsed();
                }
            }
            rig.feed.set(OFFER);
            rig.feed.package.lock().unwrap()[0] ^= 1;
            outcomes.push((rig.updates.check().await, rig.kept()));
            rig.feed.set(Reply::NoContent);
            outcomes.push((rig.updates.check().await, rig.kept()));
            let failed = |phase| (Checked::Failed { phase }, true);
            assert_eq!(
                outcomes,
                [
                    failed(Phase::Feed),
                    failed(Phase::Feed),
                    failed(Phase::Feed),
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
            let refused = (rig.updates.check().await, rig.kept());
            rig.updates.trust.listed.store(true, Ordering::SeqCst);
            let selected = (rig.updates.check().await, rig.kept());
            assert_eq!(
                (refused, selected, rig.feed.downloads.load(Ordering::SeqCst)),
                (
                    (Checked::Failed { phase: Phase::Integrity }, false),
                    (Checked::Candidate { version: "0.1.1".into() }, true),
                    0
                )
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
                outcomes.push((rig.updates.check().await, rig.kept()));
            }
            let refused = (Checked::Failed { phase: Phase::Integrity }, false);
            assert_eq!(outcomes, [refused.clone(), refused, (Checked::Candidate { version: "0.1.1".into() }, true)]);
        });
    }

    #[test]
    fn a_candidate_whose_key_the_trust_store_no_longer_authorizes_is_discarded_before_any_stop() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            *rig.updates.trust.key_id.lock().unwrap() = "0807060504030201";
            assert_eq!(
                (rig.updates.apply(id("rotated"), "0.1.1").await, rig.kept(), rig.stops(), rig.applies()),
                (Applied::Untrusted, false, 0, 0)
            );
        });
    }

    #[test]
    fn a_verified_key_withdrawal_discards_the_candidate_and_an_unverified_store_keeps_it() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let mut outcomes = Vec::new();
            for withheld in [Authorized::Unverified, Authorized::Withdrawn] {
                *rig.updates.trust.withheld.lock().unwrap() = Some(withheld);
                outcomes.push((rig.updates.apply(id("withheld"), "0.1.1").await, rig.kept()));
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
            assert_eq!(rig.updates.check().await, Checked::Candidate { version: "0.1.1".into() });
            let rebuilt = [RELEASE, BYTES].map(|file| std::fs::read(rig.dir.join(file)).unwrap());
            stage(PACKAGE, SECOND_SIGNED);
            assert_eq!(rig.updates.check().await, Checked::Candidate { version: "0.1.1".into() });
            for (file, bytes) in [RELEASE, BYTES].into_iter().zip(rebuilt) {
                std::fs::write(rig.dir.join(file), bytes).unwrap();
            }
            stage(REBUILT, REBUILT_SIGNED);
            assert_eq!(
                (rig.updates.apply(id("swapped"), "0.1.1").await, rig.kept(), rig.stops(), rig.applies()),
                (Applied::Damaged, false, 0, 0)
            );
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
                outcomes.push((rig.updates.check().await, rig.kept()));
            }
            let refused = (Checked::Failed { phase: Phase::Integrity }, false);
            assert_eq!(outcomes, [refused.clone(), refused]);
        });
    }

    #[test]
    fn a_matching_fresh_offer_records_the_receipt_and_hands_off_once() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let outcome = rig.updates.apply(id("first"), "v0.1.1").await;
            let receipt: Receipt = serde_json::from_slice(&std::fs::read(rig.dir.join(ATTEMPTS).join("first.json")).unwrap()).unwrap();
            assert_eq!(
                (outcome, rig.stops(), rig.applies(), rig.updates.stop.receipted.lock().unwrap().clone()),
                (Applied::HandedOff, 1, 1, vec![true])
            );
            assert_eq!(
                (
                    receipt.stage,
                    receipt.version.as_str(),
                    receipt.target.as_str(),
                    receipt.digest,
                    receipt.release["version"].as_str()
                ),
                (Stage::HandedOff, "0.1.1", TARGET, digest(PACKAGE), Some("0.1.1"))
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
            let first = (rig.updates.apply(id("damaged"), "0.1.1").await, rig.kept());
            assert_eq!(rig.updates.check().await, Checked::Candidate { version: "0.1.1".into() });
            let mut release: serde_json::Value = serde_json::from_slice(&std::fs::read(rig.dir.join(RELEASE)).unwrap()).unwrap();
            release["version"] = "0.1.0".into();
            std::fs::write(rig.dir.join(RELEASE), release.to_string()).unwrap();
            let second = (rig.updates.apply(id("old"), "0.1.0").await, rig.kept());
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
                outcomes.push((rig.updates.apply(id("fresh"), "0.1.1").await, rig.kept()));
            }
            rig.feed.set(OFFER);
            assert_eq!(rig.updates.check().await, Checked::Candidate { version: "0.1.1".into() });
            rig.feed.set(Reply::Offer {
                version: "0.1.1",
                signature: SIGNED,
                path: "/package-moved",
            });
            outcomes.push((rig.updates.apply(id("fresh"), "0.1.1").await, rig.kept()));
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
            for (reply, attempt) in [(Reply::Moved, "moved"), (Reply::Dynamic, "dynamic")] {
                rig.feed.set(reply);
                let applied = rig.updates.apply(id(attempt), "0.1.1").await;
                refused.push((applied, rig.kept(), rig.updates.check().await, rig.stops()));
            }
            rig.feed.set(Reply::Split);
            let split = rig.updates.apply(id("split"), "0.1.1").await;
            let ineligible = (Applied::Deferred, true, Checked::Failed { phase: Phase::Feed }, 0);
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
                    refused.updates.apply(id("refused"), "0.1.1").await,
                    refused.applies(),
                    refused.kept(),
                    failed.updates.apply(id("failed"), "0.1.1").await,
                    failed.updates.stop.resumes.load(Ordering::SeqCst),
                ),
                (Applied::StopRefused, 0, true, Applied::ApplyFailed, 1)
            );
        });
    }

    #[test]
    fn a_second_apply_during_the_first_is_busy() {
        tauri::async_runtime::block_on(async {
            let (engine, waited, release) = gated();
            let rig = ready(Host::Nsis, engine, Native::default()).await;
            let updates = rig.updates.clone();
            let first = std::thread::spawn(move || tauri::async_runtime::block_on(updates.apply(id("first"), "0.1.1")));
            waited.recv_timeout(Duration::from_secs(10)).unwrap();
            let second = tokio::time::timeout(Duration::from_secs(5), rig.updates.apply(id("second"), "0.1.1")).await;
            release.send(()).unwrap();
            assert_eq!((first.join().unwrap(), second, rig.applies()), (Applied::HandedOff, Ok(Applied::Busy), 1));
        });
    }

    #[test]
    fn a_retry_of_the_running_attempt_waits_for_its_outcome() {
        tauri::async_runtime::block_on(async {
            let (engine, waited, release) = gated();
            let rig = ready(Host::Nsis, engine, Native::default()).await;
            let updates = rig.updates.clone();
            let first = std::thread::spawn(move || tauri::async_runtime::block_on(updates.apply(id("same"), "0.1.1")));
            waited.recv_timeout(Duration::from_secs(10)).unwrap();
            let updates = rig.updates.clone();
            let retry = tauri::async_runtime::spawn(async move { updates.apply(id("same"), "0.1.1").await });
            tokio::time::sleep(Duration::from_millis(200)).await;
            release.send(()).unwrap();
            assert_eq!(
                (first.join().unwrap(), retry.await.unwrap(), rig.stops(), rig.applies()),
                (Applied::HandedOff, Applied::HandedOff, 1, 1)
            );
        });
    }

    #[test]
    fn a_repeated_attempt_id_returns_its_receipt_or_a_conflict() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let outcomes = [
                rig.updates.apply(id("first"), "0.1.1").await,
                rig.updates.apply(id("first"), "0.1.1").await,
                rig.updates.apply(id("first"), "0.1.2").await,
                rig.updates.apply(id("FIRST"), "0.1.1").await,
            ];
            assert_eq!(
                (outcomes, rig.stops(), rig.applies()),
                ([Applied::HandedOff, Applied::HandedOff, Applied::Conflict, Applied::Conflict], 1, 1)
            );
        });
    }

    #[test]
    fn an_accepted_attempt_resumes_its_own_candidate_at_the_start() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            rig.pending("pending.json", |_| {});
            let mut changed = std::fs::read(rig.dir.join(BYTES)).unwrap();
            changed[0] ^= 1;
            std::fs::write(rig.dir.join(BYTES), &changed).unwrap();
            let other = (rig.updates.resume().await, rig.updates.apply(id("pending"), "0.1.1").await);
            changed[0] ^= 1;
            std::fs::write(rig.dir.join(BYTES), &changed).unwrap();
            let own = rig.updates.resume().await;
            assert_eq!(
                (other, own, rig.stops(), rig.applies()),
                ((None, Applied::Conflict), Some(Applied::HandedOff), 1, 1)
            );
        });
    }

    #[test]
    fn a_stale_accepted_receipt_does_not_hide_the_one_for_the_current_candidate() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            rig.pending("a-moved.json", |receipt| {
                receipt.release["platforms"][TARGET]["url"] = "http://127.0.0.1:1/package-old".into()
            });
            rig.pending("a-stale.json", |receipt| receipt.digest = digest(b"an older candidate"));
            rig.pending("b-current.json", |_| {});
            let resumed = rig.updates.resume().await;
            let stage = |file: &str| {
                serde_json::from_slice::<Receipt>(&std::fs::read(rig.dir.join(ATTEMPTS).join(file)).unwrap())
                    .unwrap()
                    .stage
            };
            assert_eq!(
                (resumed, rig.stops(), rig.applies(), stage("a-moved.json"), stage("a-stale.json")),
                (Some(Applied::HandedOff), 1, 1, Stage::Accepted, Stage::Accepted)
            );
        });
    }

    #[test]
    fn a_staged_receipt_is_not_resumed() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            rig.pending("pending.partial", |_| {});
            assert_eq!((rig.updates.resume().await, rig.stops()), (None, 0));
        });
    }

    #[test]
    fn the_deb_install_is_unavailable_before_the_stop_at_a_start_and_a_request() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Deb, Engine::default(), Native::default()).await;
            rig.pending("pending.json", |_| {});
            assert_eq!(
                (
                    rig.updates.resume().await,
                    rig.updates.apply(id("request"), "0.1.1").await,
                    rig.stops(),
                    rig.applies(),
                    rig.kept(),
                ),
                (Some(Applied::Unavailable), Applied::Unavailable, 0, 0, true)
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
            let locked = rig.updates.apply(id("locked"), "0.1.1").await;
            std::fs::set_permissions(&folder, Permissions::from_mode(0o755)).unwrap();
            let locking = folder.path().to_path_buf();
            *rig.feed.hook.lock().unwrap() = Some(Box::new(move || std::fs::set_permissions(&locking, Permissions::from_mode(0o555)).unwrap()));
            let late = rig.updates.apply(id("late"), "0.1.1").await;
            let stops = rig.stops();
            std::fs::set_permissions(&folder, Permissions::from_mode(0o755)).unwrap();
            let open = rig.updates.apply(id("open"), "0.1.1").await;
            assert_eq!(
                (locked, late, stops, open, rig.applies()),
                (Applied::Unavailable, Applied::Unavailable, 0, Applied::HandedOff, 1)
            );
        });
    }

    #[test]
    fn an_attempt_id_names_one_receipt_file() {
        let parsed = ["first-1.a_b", "", "..", ".hidden", "a/b", &"x".repeat(65)].map(|candidate| AttemptId::try_from(candidate.to_owned()).is_ok());
        assert_eq!(parsed, [true, false, false, false, false, false]);
    }
}
