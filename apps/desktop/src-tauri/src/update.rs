use ownmcp_supervisor::{Paused, Supervisor};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Error, Update, Updater, UpdaterExt};
use tokio::sync::Mutex;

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
    stage: Stage,
}

pub trait Stop: Send + Sync {
    type Held: Send;
    fn stop(&self) -> Option<Self::Held>;
}

pub trait Apply: Send + Sync {
    fn apply(&self, update: &Update, bytes: &[u8]) -> tauri_plugin_updater::Result<()>;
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

type Build = Box<dyn Fn() -> tauri_plugin_updater::Result<Updater> + Send + Sync>;

pub struct Updates<S, A> {
    dir: PathBuf,
    host: Host,
    updater: Build,
    stop: S,
    apply: A,
    slot: Mutex<()>,
}

const RELEASE: &str = "candidate.json";
const BYTES: &str = "candidate.bin";
const ATTEMPTS: &str = "attempts";

impl<S: Stop, A: Apply> Updates<S, A> {
    pub fn new(dir: PathBuf, host: Host, updater: Build, stop: S, apply: A) -> Updates<S, A> {
        Updates {
            dir,
            host,
            updater,
            stop,
            apply,
            slot: Mutex::new(()),
        }
    }

    pub async fn check(&self) -> Checked {
        let Ok(_slot) = self.slot.try_lock() else {
            return Checked::Busy;
        };
        let Ok(updater) = (self.updater)() else {
            return Checked::Failed { phase: Phase::Feed };
        };
        let update = match updater.check().await {
            Ok(Some(update)) => update,
            Ok(None) => {
                self.clear();
                return Checked::Current;
            }
            Err(_) => return Checked::Failed { phase: Phase::Feed },
        };
        let bytes = match update.download(|_, _| {}, || {}).await {
            Ok(bytes) => bytes,
            Err(error) => return Checked::Failed { phase: phase_of(&error) },
        };
        match self.keep(&update, &bytes) {
            Ok(()) => Checked::Candidate { version: update.version },
            Err(_) => Checked::Failed { phase: Phase::Store },
        }
    }

    pub async fn apply(&self, attempt: AttemptId, version: &str) -> Applied {
        let version = version.trim().trim_start_matches('v');
        if let Some(receipt) = self.receipt(&attempt) {
            if receipt.version != version {
                return Applied::Conflict;
            }
            if let Some(recorded) = recorded(receipt.stage) {
                return recorded;
            }
        }
        let Ok(_slot) = self.slot.try_lock() else {
            return Applied::Busy;
        };
        self.attempt(attempt, version).await
    }

    pub async fn resume(&self) -> Option<Applied> {
        let pending = fs::read_dir(self.dir.join(ATTEMPTS))
            .ok()?
            .filter_map(|entry| serde_json::from_slice::<Receipt>(&fs::read(entry.ok()?.path()).ok()?).ok())
            .find(|receipt| receipt.stage == Stage::Accepted)?;
        let attempt = AttemptId::try_from(pending.attempt).ok()?;
        Some(self.apply(attempt, &pending.version).await)
    }

    async fn attempt(&self, attempt: AttemptId, version: &str) -> Applied {
        if !self.host.unattended() {
            return Applied::Unavailable;
        }
        let Some((release, bytes)) = self.candidate() else {
            return Applied::NoCandidate;
        };
        let Ok(updater) = (self.updater)() else {
            return Applied::Deferred;
        };
        let cached = match updater.restore_update(release.clone()) {
            Ok(Some(update)) if update.verify(&bytes).is_ok() => update,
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
            Ok(Some(fresh)) => fresh,
            Ok(None) => {
                self.clear();
                return Applied::Withdrawn;
            }
            Err(_) => return Applied::Deferred,
        };
        if offer(&fresh) != offer(&cached) {
            self.clear();
            return Applied::Changed;
        }
        let mut receipt = Receipt {
            attempt: attempt.0,
            version: version.to_owned(),
            target: cached.target.clone(),
            release,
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

    fn keep(&self, update: &Update, bytes: &[u8]) -> io::Result<()> {
        durable(&self.dir.join(BYTES), bytes)?;
        durable(&self.dir.join(RELEASE), &serde_json::to_vec(&update.raw_json)?)
    }

    fn candidate(&self) -> Option<(serde_json::Value, Vec<u8>)> {
        let release = serde_json::from_slice(&fs::read(self.dir.join(RELEASE)).ok()?).ok()?;
        Some((release, fs::read(self.dir.join(BYTES)).ok()?))
    }

    fn clear(&self) {
        let _ = fs::remove_file(self.dir.join(RELEASE));
        let _ = fs::remove_file(self.dir.join(BYTES));
    }

    fn receipt(&self, attempt: &AttemptId) -> Option<Receipt> {
        serde_json::from_slice(&fs::read(self.dir.join(ATTEMPTS).join(format!("{}.json", attempt.0))).ok()?).ok()
    }

    fn record(&self, receipt: &Receipt) -> io::Result<()> {
        durable(
            &self.dir.join(ATTEMPTS).join(format!("{}.json", receipt.attempt)),
            &serde_json::to_vec(receipt)?,
        )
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

pub type Shell = Updates<Supervised, Installer>;

pub fn shell(app: &AppHandle, supervisor: Supervisor) -> Result<Shell, Box<dyn std::error::Error>> {
    let handle = app.clone();
    let updater: Build = Box::new(move || handle.updater_builder().on_before_exit(|| {}).build());
    Ok(Updates::new(
        app.path().app_data_dir()?.join("update"),
        Host::current()?,
        updater,
        Supervised(supervisor),
        Installer(app.clone()),
    ))
}

fn recorded(stage: Stage) -> Option<Applied> {
    match stage {
        Stage::Accepted => None,
        Stage::StopRefused => Some(Applied::StopRefused),
        Stage::HandedOff => Some(Applied::HandedOff),
        Stage::ApplyFailed => Some(Applied::ApplyFailed),
    }
}

fn offer(update: &Update) -> (&str, &str, &str) {
    (&update.version, update.download_url.as_str(), &update.signature)
}

fn phase_of(error: &Error) -> Phase {
    match error {
        Error::Minisign(_) | Error::SignedVersionMismatch { .. } | Error::MissingSignedVersion | Error::Base64(_) | Error::SignatureUtf8(_) => Phase::Integrity,
        _ => Phase::Download,
    }
}

fn durable(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    fs::create_dir_all(parent)?;
    let staged = path.with_extension("partial");
    let mut file = File::create(&staged)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(&staged, path)?;
    #[cfg(unix)]
    File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{ATTEMPTS, AttemptId, BYTES, Build, Checked, Host, Phase, RELEASE, Receipt, Stage, Updates};
    use super::{Applied, Apply, Stop};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::mpsc::{Receiver, Sender, channel};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::App;
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
    use tauri_plugin_updater::{Update, UpdaterExt};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const PACKAGE: &[u8] = include_bytes!("../tests/update/package-0.1.1.bin");
    const SIGNED: &str = include_str!("../tests/update/package-0.1.1.bin.sig");
    const UNVERSIONED: &str = include_str!("../tests/update/package-unversioned.bin.sig");
    const TARGETS: [&str; 6] = [
        "linux-x86_64",
        "linux-x86_64-deb",
        "darwin-aarch64",
        "darwin-aarch64-app",
        "windows-x86_64",
        "windows-x86_64-nsis",
    ];

    #[derive(Clone, Copy)]
    enum Reply {
        Offer {
            version: &'static str,
            signature: &'static str,
            path: &'static str,
        },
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

    struct Feed {
        reply: Mutex<Reply>,
        package: Mutex<Vec<u8>>,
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
            match *self.reply.lock().unwrap() {
                Reply::Offer { version, signature, path } => {
                    let url = format!("http://127.0.0.1:{}{path}", self.port);
                    let platforms: serde_json::Map<_, _> = TARGETS
                        .iter()
                        .map(|target| ((*target).to_owned(), serde_json::json!({ "url": url, "signature": signature.trim() })))
                        .collect();
                    let release = serde_json::json!({ "version": version, "pub_date": "2026-12-09T00:00:00Z", "platforms": platforms });
                    Some(("200 OK", release.to_string().into_bytes()))
                }
                Reply::NoContent => Some(("204 No Content", Vec::new())),
                Reply::Unavailable => Some(("503 Service Unavailable", Vec::new())),
                Reply::Malformed => Some(("200 OK", b"{\"version\":".to_vec())),
                Reply::Stalled => None,
            }
        }
    }

    async fn feed() -> Arc<Feed> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let feed = Arc::new(Feed {
            reply: Mutex::new(OFFER),
            package: Mutex::new(PACKAGE.to_vec()),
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
                    let Some((status, body)) = feed.answer(&path) else {
                        tokio::time::sleep(Duration::from_secs(30)).await;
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
        Box::new(move || {
            handle
                .updater_builder()
                .endpoints(vec![endpoint.clone()])?
                .timeout(Duration::from_secs(1))
                .build()
        })
    }

    fn scratch() -> PathBuf {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("ownmcp-update-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&dir).unwrap();
        dir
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
        updates: Arc<Updates<Engine, Native>>,
    }

    impl Rig {
        fn engine(&self) -> &Engine {
            &self.updates.stop
        }

        fn native(&self) -> &Native {
            &self.updates.apply
        }

        fn kept(&self) -> bool {
            self.dir.join(RELEASE).exists() && self.dir.join(BYTES).exists()
        }
    }

    async fn rig(host: Host, engine: Engine, native: Native) -> Rig {
        let app = app();
        let feed = feed().await;
        let dir = scratch();
        let engine = Engine { dir: dir.clone(), ..engine };
        let updates = Arc::new(Updates::new(dir.clone(), host, built(&app, &feed), engine, native));
        Rig { _app: app, feed, dir, updates }
    }

    async fn ready(host: Host, engine: Engine, native: Native) -> Rig {
        let rig = rig(host, engine, native).await;
        assert_eq!(rig.updates.check().await, Checked::Candidate { version: "0.1.1".into() });
        rig
    }

    fn id(id: &str) -> AttemptId {
        AttemptId::try_from(id.to_owned()).unwrap()
    }

    #[test]
    fn each_feed_failure_names_its_phase_and_a_204_clears_the_candidate() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let mut outcomes = Vec::new();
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
                outcomes.push((rig.updates.check().await, rig.kept()));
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
                (
                    outcome,
                    rig.engine().stops.load(Ordering::SeqCst),
                    rig.native().applies.load(Ordering::SeqCst),
                    rig.engine().receipted.lock().unwrap().clone()
                ),
                (Applied::HandedOff, 1, 1, vec![true])
            );
            assert_eq!(
                (receipt.stage, receipt.version.as_str(), receipt.release["version"].as_str()),
                (Stage::HandedOff, "0.1.1", Some("0.1.1"))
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
                (
                    first,
                    second,
                    rig.engine().stops.load(Ordering::SeqCst),
                    rig.native().applies.load(Ordering::SeqCst)
                ),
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
                (outcomes, rig.engine().stops.load(Ordering::SeqCst)),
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
                    refused.native().applies.load(Ordering::SeqCst),
                    refused.kept(),
                    failed.updates.apply(id("failed"), "0.1.1").await,
                    failed.engine().resumes.load(Ordering::SeqCst),
                ),
                (Applied::StopRefused, 0, true, Applied::ApplyFailed, 1)
            );
        });
    }

    #[test]
    fn a_second_apply_during_the_first_is_busy() {
        tauri::async_runtime::block_on(async {
            let (entered, waited) = channel();
            let (release, released) = channel();
            let rig = ready(
                Host::Nsis,
                Engine {
                    gate: Some((entered, Mutex::new(released))),
                    ..Engine::default()
                },
                Native::default(),
            )
            .await;
            let updates = rig.updates.clone();
            let first = tauri::async_runtime::spawn(async move { updates.apply(id("first"), "0.1.1").await });
            waited.recv_timeout(Duration::from_secs(10)).unwrap();
            let second = rig.updates.apply(id("second"), "0.1.1").await;
            release.send(()).unwrap();
            assert_eq!(
                (first.await.unwrap(), second, rig.native().applies.load(Ordering::SeqCst)),
                (Applied::HandedOff, Applied::Busy, 1)
            );
        });
    }

    #[test]
    fn a_repeated_attempt_id_returns_its_receipt_or_a_conflict() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            let outcomes = [
                rig.updates.apply(id("same"), "0.1.1").await,
                rig.updates.apply(id("same"), "0.1.1").await,
                rig.updates.apply(id("same"), "0.1.2").await,
            ];
            assert_eq!(
                (outcomes, rig.engine().stops.load(Ordering::SeqCst), rig.native().applies.load(Ordering::SeqCst)),
                ([Applied::HandedOff, Applied::HandedOff, Applied::Conflict], 1, 1)
            );
        });
    }

    fn pending(dir: &Path) {
        let receipt = Receipt {
            attempt: "pending".into(),
            version: "0.1.1".into(),
            target: "linux".into(),
            release: serde_json::json!({}),
            stage: Stage::Accepted,
        };
        std::fs::create_dir_all(dir.join(ATTEMPTS)).unwrap();
        std::fs::write(dir.join(ATTEMPTS).join("pending.json"), serde_json::to_vec(&receipt).unwrap()).unwrap();
    }

    #[test]
    fn an_accepted_attempt_resumes_at_the_start() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Nsis, Engine::default(), Native::default()).await;
            pending(&rig.dir);
            assert_eq!(
                (rig.updates.resume().await, rig.native().applies.load(Ordering::SeqCst)),
                (Some(Applied::HandedOff), 1)
            );
        });
    }

    #[test]
    fn the_deb_install_is_unavailable_before_the_stop_at_a_start_and_a_request() {
        tauri::async_runtime::block_on(async {
            let rig = ready(Host::Deb, Engine::default(), Native::default()).await;
            pending(&rig.dir);
            assert_eq!(
                (
                    rig.updates.resume().await,
                    rig.updates.apply(id("request"), "0.1.1").await,
                    rig.engine().stops.load(Ordering::SeqCst),
                    rig.native().applies.load(Ordering::SeqCst),
                    rig.kept(),
                ),
                (Some(Applied::Unavailable), Applied::Unavailable, 0, 0, true)
            );
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_bundle_in_a_folder_the_user_cannot_write_is_unavailable_before_the_stop() {
        use std::os::unix::fs::PermissionsExt;
        tauri::async_runtime::block_on(async {
            let folder = scratch();
            let bundle = folder.join("OwnMCP.app");
            std::fs::create_dir_all(&bundle).unwrap();
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o555)).unwrap();
            let rig = ready(Host::Bundle(bundle), Engine::default(), Native::default()).await;
            let locked = rig.updates.apply(id("locked"), "0.1.1").await;
            let stops = rig.engine().stops.load(Ordering::SeqCst);
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
            let open = rig.updates.apply(id("open"), "0.1.1").await;
            assert_eq!(
                (locked, stops, open, rig.native().applies.load(Ordering::SeqCst)),
                (Applied::Unavailable, 0, Applied::HandedOff, 1)
            );
        });
    }

    #[test]
    fn an_attempt_id_names_one_receipt_file() {
        let parsed = ["first-1.a_b", "", "..", ".hidden", "a/b", &"x".repeat(65)].map(|candidate| AttemptId::try_from(candidate.to_owned()).is_ok());
        assert_eq!(parsed, [true, false, false, false, false, false]);
    }
}
