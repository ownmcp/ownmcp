use crate::now_millis;
use crate::releases::{FIXTURE_ROOT, placeholder};
use crate::update::digest;
use ownmcp_control::Registry;
use ownmcp_control::generated::{RegistryState, RegistryStateFailure as Failure, RegistryStateFile};
use ownmcp_trust::{Document, Error, Repository, Store, Wanted, document, write_atomic};
use serde::{Deserialize, Serialize};
use std::error::Error as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;
use tough::{HttpTransport, HttpTransportBuilder, TransportError};
use url::{ParseError, Url};

const LINE: u32 = 1;

const ROOT: &[u8] = if FIXTURE_ROOT {
    include_bytes!("../../../../release/tuf/fixtures/registry-root.json")
} else {
    include_bytes!("../../../../release/registry/root.json")
};

const PUBLIC: &str = "https://registry.ownmcp.dev/1/";

const ADDRESS: &str = if FIXTURE_ROOT { "http://127.0.0.1:31812/" } else { PUBLIC };

const _: () = assert!(
    FIXTURE_ROOT || !placeholder(ROOT),
    "release/registry/root.json is the placeholder, so a release build would trust no root; build a test or drill app with --features fixture-root"
);

const TARGET: &str = "recipes.json";
const MOST: u64 = 32_000_000;
const STATE: &str = "state.json";
const TRUST: &str = "trust.json";
const DAMAGED: &str = "trust.json.damaged";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    connect: Duration,
    attempt: Duration,
    repeats: u32,
    run: Duration,
}

impl Limits {
    const PRODUCT: Limits = Limits {
        connect: Duration::from_secs(10),
        attempt: Duration::from_secs(30),
        repeats: 1,
        run: Duration::from_secs(240),
    };

    fn transport(&self) -> HttpTransport {
        HttpTransportBuilder::new()
            .connect_timeout(self.connect)
            .timeout(self.attempt)
            .tries(self.repeats)
            .build()
    }
}

fn repository(address: &str) -> Result<Repository, ParseError> {
    let base = Url::parse(address)?;
    Ok(Repository {
        metadata: base.join("metadata/")?,
        targets: base.join("targets/")?,
    })
}

pub struct Origin {
    line: u32,
    root: Vec<u8>,
    repository: Repository,
    limits: Limits,
}

impl Origin {
    pub fn built_in() -> Origin {
        Origin {
            line: LINE,
            root: ROOT.to_vec(),
            repository: repository(ADDRESS).expect("the built-in address of the registry is a URL"),
            limits: Limits::PRODUCT,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Kept {
    sha256: String,
    length: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Checked {
    checked_at: u64,
    file: Kept,
}

#[derive(Default)]
struct Standing {
    running: bool,
    checked: Option<Checked>,
    failure: Option<Failure>,
}

struct Line {
    folder: PathBuf,
    store: Store,
    origin: Origin,
    tidied: AtomicBool,
    standing: Mutex<Standing>,
}

pub struct Recipes(Arc<Line>);

impl Recipes {
    pub fn new(app_data: &Path, origin: Origin) -> Recipes {
        let folder = app_data.join("registry").join(origin.line.to_string());
        Recipes(Arc::new(Line {
            store: Store::new(folder.join("trust")),
            standing: Mutex::new(Standing {
                checked: last_checked(&folder),
                ..Standing::default()
            }),
            folder,
            origin,
            tidied: AtomicBool::new(false),
        }))
    }
}

impl Registry for Recipes {
    fn state(&self) -> RegistryState {
        let standing = self.0.standing();
        let file = standing.checked.as_ref().map(|checked| &checked.file);
        RegistryState {
            line: self.0.origin.line.into(),
            running: standing.running,
            checked_at: standing.checked.as_ref().map(|checked| wire(checked.checked_at)),
            failure: standing.failure,
            file: file.map(|file| RegistryStateFile {
                path: self.0.path(&file.sha256).to_string_lossy().into_owned(),
                sha256: file.sha256.clone(),
                length: wire(file.length),
            }),
        }
    }

    fn refresh(&self) {
        if !std::mem::replace(&mut self.0.standing().running, true) {
            let run = Run {
                line: Arc::clone(&self.0),
                outcome: Err(Failure::Refused),
            };
            let _ = thread::Builder::new().name("registry".into()).spawn(move || run.work());
        }
    }
}

struct Run {
    line: Arc<Line>,
    outcome: Result<Checked, Failure>,
}

impl Run {
    fn work(mut self) {
        self.outcome = self.line.run();
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let mut standing = self.line.standing();
        standing.running = false;
        standing.failure = self.outcome.as_ref().err().copied();
        if let Ok(checked) = &self.outcome {
            standing.checked = Some(checked.clone());
        }
    }
}

impl Line {
    fn standing(&self) -> MutexGuard<'_, Standing> {
        self.standing.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn path(&self, sha256: &str) -> PathBuf {
        self.folder.join(format!("{sha256}.json"))
    }

    fn whole(&self, sha256: &str) -> bool {
        fs::read(self.path(sha256)).is_ok_and(|bytes| digest(&bytes) == sha256)
    }

    fn run(&self) -> Result<Checked, Failure> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| Failure::Refused)?;
        let outcome = runtime.block_on(async { tokio::time::timeout(self.origin.limits.run, self.check()).await });
        runtime.shutdown_background();
        outcome.unwrap_or(Err(Failure::Offline))
    }

    async fn check(&self) -> Result<Checked, Failure> {
        let current = self.standing().checked.as_ref().map(|checked| checked.file.clone());
        if !self.tidied.swap(true, Ordering::SeqCst) {
            self.tidy(current.as_ref());
        }
        let known = current.filter(|file| self.whole(&file.sha256));
        let file = match self.verified(known.as_ref()).await? {
            Document::Unchanged => known.ok_or(Failure::Refused)?,
            Document::New { bytes, sha256 } => self.keep(&bytes, sha256)?,
        };
        let checked = Checked {
            checked_at: now_millis(),
            file,
        };
        let state = serde_json::to_vec(&checked).map_err(|_| Failure::Storage)?;
        write_atomic(&self.folder.join(STATE), &state).map_err(|_| Failure::Storage)?;
        Ok(checked)
    }

    async fn verified(&self, known: Option<&Kept>) -> Result<Document, Failure> {
        let read = match self.document(known).await {
            Err(Error::Corrupt(_)) if self.moved_damaged_trust_aside() => self.document(known).await,
            read => read,
        };
        read.map_err(|error| failure(&error))
    }

    async fn document(&self, known: Option<&Kept>) -> Result<Document, Error> {
        let Origin { root, repository, limits, .. } = &self.origin;
        let wanted = Wanted {
            name: TARGET,
            most: MOST,
            known: known.map(|file| file.sha256.as_str()),
        };
        document(&self.store, root, limits.transport(), repository, wanted).await
    }

    fn moved_damaged_trust_aside(&self) -> bool {
        let trust = self.folder.join("trust");
        let Ok(_lock) = self.store.lock() else {
            return false;
        };
        let damaged = matches!(self.store.root_version(), Ok(None) | Err(Error::Corrupt(_)));
        let moved = damaged && fs::rename(trust.join(TRUST), trust.join(DAMAGED)).is_ok();
        if moved {
            eprintln!("registry {}: the damaged trust state is now {DAMAGED}", self.origin.line);
        }
        moved
    }

    fn keep(&self, bytes: &[u8], sha256: String) -> Result<Kept, Failure> {
        if !self.whole(&sha256) {
            write_atomic(&self.path(&sha256), bytes).map_err(|_| Failure::Storage)?;
        }
        Ok(Kept {
            length: bytes.len() as u64,
            sha256,
        })
    }

    fn tidy(&self, current: Option<&Kept>) {
        let Ok(entries) = fs::read_dir(&self.folder) else {
            return;
        };
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name();
            let hash = name.to_str().and_then(file_hash);
            if hash.is_some_and(|hash| current.is_none_or(|file| file.sha256 != hash)) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

fn last_checked(folder: &Path) -> Option<Checked> {
    let checked: Checked = serde_json::from_slice(&fs::read(folder.join(STATE)).ok()?).ok()?;
    is_hash(&checked.file.sha256).then_some(checked)
}

fn is_hash(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn file_hash(name: &str) -> Option<&str> {
    let hash = name.strip_suffix(".tmp").unwrap_or(name).strip_suffix(".json")?;
    is_hash(hash).then_some(hash)
}

fn wire(number: u64) -> i64 {
    i64::try_from(number).unwrap_or(i64::MAX)
}

fn failure(error: &Error) -> Failure {
    use tough::error::Error as Tough;
    match error {
        Error::Busy | Error::Store(_) | Error::Corrupt(_) => Failure::Storage,
        Error::Tough(error) => match &**error {
            Tough::Transport { source, .. } => transport_failure(source),
            Tough::ExpiredMetadata { .. } => Failure::Expired,
            Tough::SystemTimeSteppedBackward { .. } => Failure::Clock,
            Tough::DatastoreInit { .. }
            | Tough::DatastoreCreate { .. }
            | Tough::DatastoreOpen { .. }
            | Tough::DatastoreRemove { .. }
            | Tough::DatastoreSerialize { .. } => Failure::Storage,
            _ => Failure::Refused,
        },
        _ => Failure::Refused,
    }
}

fn transport_failure(error: &TransportError) -> Failure {
    let cause = error.source();
    if cause.is_some_and(|cause| cause.is::<tough::error::Error>()) {
        return Failure::Refused;
    }
    let status = cause.and_then(|cause| cause.downcast_ref::<reqwest::Error>()).and_then(reqwest::Error::status);
    if status == Some(reqwest::StatusCode::NOT_FOUND) && error.url().ends_with("/timestamp.json") {
        Failure::Gone
    } else {
        Failure::Offline
    }
}

#[cfg(test)]
#[path = "../tests/registry/server.rs"]
mod server;

#[cfg(test)]
mod tests {
    use super::server::{Reply, Served, fixtures, recipes_of};
    use super::{Failure, LINE, Limits, MOST, Origin, PUBLIC, Recipes, TARGET, repository};
    use aws_lc_rs::digest::{SHA256, digest as hashed};
    use aws_lc_rs::signature::Ed25519KeyPair;
    use ownmcp_control::generated::{AccountInNeed, AssistantArrivedParams, FolderOpenResultResult, RegistryState};
    use ownmcp_control::{Arrivals, Autostart, Folders, Needs, Registry, UpdateSetting, Work};
    use ownmcp_supervisor::{Engine, Phase, Supervisor, Timing};
    use ownmcp_trust::Store;
    use serde::de::DeserializeOwned;
    use serde_json::{Value, json};
    use std::io::{BufRead, Read, Write};
    use std::net::TcpListener;
    use std::ops::Deref;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::{Arc, Barrier, OnceLock};
    use std::time::{Duration, Instant, SystemTime};
    use std::{env, fs, thread};
    use tough::schema::{Role, Root, Snapshot, Targets, Timestamp};
    use tough::sign::Sign as _;

    const FIRST: &str = "registry-first";
    const NEWS: &str = "registry-news";
    const FIRST_AGAIN: &str = "registry-timestamp-key";
    const REGISTRY_ROOT: &str = "registry-root.json";
    const RELEASE_ROOT: &str = "root.json";
    const PLACE: &str = "OWNMCP_REGISTRY_PLACE";
    const PORT: &str = "OWNMCP_REGISTRY_PORT";
    #[cfg(unix)]
    const ROOM: &str = "OWNMCP_REGISTRY_ROOM";
    const CLOSED_PORT: u16 = 1;
    const WITHIN: Duration = Duration::from_secs(30);
    const PATIENT: Limits = Limits {
        connect: Duration::from_secs(10),
        attempt: Duration::from_secs(10),
        run: Duration::from_secs(25),
        ..Limits::PRODUCT
    };

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn digest(bytes: &[u8]) -> String {
        hex(hashed(&SHA256, bytes).as_ref())
    }

    struct Server {
        port: u16,
        served: Arc<Served>,
    }

    impl Deref for Server {
        type Target = Served;

        fn deref(&self) -> &Served {
            &self.served
        }
    }

    impl Server {
        fn new(scenario: &str) -> Server {
            let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
            let port = listener.local_addr().expect("an address").port();
            let served = Served::start(listener, scenario);
            Server { port, served }
        }

        fn origin(&self) -> Origin {
            origin(self.port, REGISTRY_ROOT)
        }
    }

    fn origin(port: u16, root: &str) -> Origin {
        Origin {
            line: 1,
            root: fs::read(fixtures().join(root)).expect("the fixture root exists"),
            repository: repository(&format!("http://127.0.0.1:{port}/")).expect("a URL"),
            limits: PATIENT,
        }
    }

    #[test]
    fn a_release_reads_its_line_of_the_public_registry() {
        let found = repository(PUBLIC).expect("a URL");
        assert_eq!(
            [found.metadata.as_str(), found.targets.as_str()],
            ["metadata", "targets"].map(|part| format!("https://registry.ownmcp.dev/{LINE}/{part}/"))
        );
    }

    fn idle(recipes: &Recipes) -> RegistryState {
        let started = Instant::now();
        loop {
            let state = recipes.state();
            if !state.running {
                return state;
            }
            assert!(started.elapsed() < WITHIN, "the run does not end");
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn refreshed(recipes: &Recipes) -> RegistryState {
        recipes.refresh();
        idle(recipes)
    }

    fn passed(recipes: &Recipes) -> RegistryState {
        let state = refreshed(recipes);
        assert_eq!(state.failure, None);
        state
    }

    fn path(state: &RegistryState) -> PathBuf {
        PathBuf::from(&state.file.as_ref().expect("the answer names a file").path)
    }

    fn contents(state: &RegistryState) -> Vec<u8> {
        let bytes = fs::read(path(state)).expect("the file exists");
        let file = state.file.as_ref().expect("the answer names a file");
        assert_eq!(
            (digest(&bytes), bytes.len()),
            (file.sha256.clone(), usize::try_from(file.length).expect("a length"))
        );
        bytes
    }

    fn last_good(state: &RegistryState) -> Value {
        let state = serde_json::to_value(state).expect("the answer is JSON");
        json!([state["file"], state["checkedAt"]])
    }

    struct Device(tempfile::TempDir);

    impl Device {
        fn new() -> Device {
            Device(tempfile::tempdir().expect("a temporary directory"))
        }

        fn at(server: &Server) -> (Device, RegistryState) {
            let device = Device::new();
            let state = passed(&device.starts(server.origin()));
            (device, state)
        }

        fn starts(&self, origin: Origin) -> Recipes {
            Recipes::new(self.0.path(), origin)
        }

        fn line(&self) -> PathBuf {
            self.0.path().join("registry/1")
        }

        fn trust(&self) -> PathBuf {
            self.line().join("trust")
        }

        fn state_of_trust(&self) -> Value {
            serde_json::from_slice(&fs::read(self.trust().join("trust.json")).expect("the trust state exists")).expect("the trust state is whole")
        }

        fn files(&self) -> Vec<String> {
            let entries = fs::read_dir(self.line()).expect("the folder of the line");
            let names = entries.map(|entry| entry.expect("an entry").file_name().to_string_lossy().into_owned());
            let mut files: Vec<String> = names.filter(|name| name.len() > 64).collect();
            files.sort();
            files
        }
    }

    fn name_of(scenario: &str) -> String {
        format!("{}.json", digest(&recipes_of(scenario)))
    }

    struct Desktop(Recipes);

    impl Autostart for Desktop {
        fn enabled(&self) -> Result<bool, String> {
            Ok(false)
        }

        fn set(&self, _enabled: bool) -> Result<(), String> {
            Ok(())
        }
    }

    impl Registry for Desktop {
        fn state(&self) -> RegistryState {
            self.0.state()
        }

        fn refresh(&self) {
            self.0.refresh();
        }
    }

    impl Needs for Desktop {
        fn need(&self, _: Vec<AccountInNeed>, _: bool) {}
    }

    impl UpdateSetting for Desktop {
        fn updates(&self) -> bool {
            true
        }

        fn set_updates(&self, _: bool) -> Result<(), String> {
            Ok(())
        }
    }

    impl Work for Desktop {
        fn busy(&self, _: bool) {}
    }

    impl Arrivals for Desktop {
        fn arrived(&self, _: AssistantArrivedParams) -> bool {
            false
        }
    }

    impl Folders for Desktop {
        fn open_folder(&self, _: String, _: Box<dyn FnOnce(FolderOpenResultResult) + Send>) {}
    }

    fn say(line: &str) {
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{line}").and_then(|()| stdout.flush()).expect("the supervisor reads");
    }

    fn ask(method: &str) -> Instant {
        say(&json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": {} }).to_string());
        Instant::now()
    }

    #[test]
    #[ignore = "the test of the supervisor runs this as its engine"]
    fn engine() {
        let place = PathBuf::from(env::var_os(PLACE).expect("the parent test names the place"));
        let mut answers = fs::File::create(place.join("answers")).expect("the record of the answers");
        say("\nready fixture");
        let mut asked = ask("registry.refresh");
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if line == "ping" {
                say("pong");
            } else if line.starts_with('{') {
                let reply: Value = serde_json::from_str(&line).expect("a reply");
                writeln!(answers, "{}", json!([asked.elapsed().as_millis(), reply["result"]["running"]])).expect("the record takes an answer");
                thread::sleep(Duration::from_millis(20));
                asked = ask("registry.show");
            }
        }
    }

    #[test]
    fn a_silent_server_neither_delays_an_answer_nor_ends_the_engine() {
        let server = Server::new(FIRST);
        let silence = server.silence.lock().expect("the server falls silent");
        let (device, place) = (Device::new(), Device::new());
        let limits = Limits {
            attempt: WITHIN,
            run: Duration::from_secs(5),
            ..PATIENT
        };
        let desktop = Arc::new(Desktop(device.starts(Origin { limits, ..server.origin() })));
        let engine = Engine {
            program: env::current_exe().expect("the test binary"),
            args: ["--exact", "registry::tests::engine", "--ignored", "--test-threads=1"].map(Into::into).to_vec(),
            envs: vec![(PLACE.into(), place.0.path().into())],
            log: None,
        };
        let timing = Timing {
            ping_every: Duration::from_millis(100),
            hang_after: Duration::from_secs(3),
            ..Timing::PRODUCT
        };
        let supervisor = Supervisor::start(engine, timing, desktop.clone(), Arc::new(|_| {})).expect("the supervisor starts");
        let ready = supervisor.wait_until(WITHIN, |status| status.phase == Phase::Running).expect("the engine runs");
        let ended = supervisor.wait_until(Duration::from_secs(8), |status| status.engine != ready.engine);
        let record = fs::read_to_string(place.0.path().join("answers")).expect("the engine recorded its answers");
        supervisor.shutdown();
        drop(silence);
        let answers: Vec<(u64, bool)> = record.lines().map(|line| serde_json::from_str(line).expect("a whole record")).collect();
        assert_eq!(ended, None);
        assert!(answers.len() > 20, "{answers:?}");
        assert!(answers.iter().all(|(millis, _)| *millis < 1000), "{answers:?}");
        assert!(answers[..10].iter().all(|(_, running)| *running), "{answers:?}");
        assert_eq!(idle(&desktop.0).failure, Some(Failure::Offline));
    }

    #[test]
    fn ten_refreshes_at_once_make_one_run() {
        let server = Server::new(FIRST);
        let device = Device::new();
        let recipes = device.starts(server.origin());
        let silence = server.silence.lock().expect("the server waits");
        let together = Barrier::new(10);
        thread::scope(|scope| {
            for _ in 0..10 {
                scope.spawn(|| {
                    together.wait();
                    recipes.refresh();
                    assert!(recipes.state().running);
                });
            }
        });
        drop(silence);
        assert_eq!(contents(&idle(&recipes)), recipes_of(FIRST));
        thread::sleep(Duration::from_millis(500));
        assert_eq!(server.asked("timestamp.json"), 1);
    }

    type Case = (&'static str, Failure, fn(&Device, &Server) -> Origin);

    fn without_the_file(device: &Device) {
        fs::remove_file(device.line().join(name_of(NEWS))).expect("the file existed");
    }

    fn under_another_root(device: &Device, server: &Server, scenario: &str) -> Origin {
        fs::remove_dir_all(device.trust()).expect("the trust state existed");
        server.serve(scenario);
        origin(server.port, RELEASE_ROOT)
    }

    fn blocked(place: PathBuf) {
        let _ = fs::remove_file(&place);
        fs::create_dir(place).expect("a folder in the place of a file");
    }

    const FAILURES: [Case; 15] = [
        ("connection refused", Failure::Offline, |_, _| origin(CLOSED_PORT, REGISTRY_ROOT)),
        ("403 on timestamp.json", Failure::Offline, |_, server| {
            server.reply("timestamp.json", Reply::Status(403));
            server.origin()
        }),
        ("404 on the snapshot", Failure::Offline, |_, server| {
            server.reply("1001.snapshot.json", Reply::Status(404));
            server.origin()
        }),
        ("404 on timestamp.json", Failure::Gone, |_, server| {
            server.reply("timestamp.json", Reply::Status(404));
            server.origin()
        }),
        ("expired", Failure::Expired, |device, server| under_another_root(device, server, "expired")),
        ("older", Failure::Refused, |_, server| {
            server.serve(FIRST);
            server.origin()
        }),
        ("one signature", Failure::Refused, |_, server| {
            server.serve("registry-one-signature");
            server.origin()
        }),
        ("over the limit", Failure::Refused, |device, server| {
            without_the_file(device);
            server.serve("registry-large");
            server.origin()
        }),
        ("another file under the hash", Failure::Refused, |device, server| {
            without_the_file(device);
            let changed = vec![b' '; recipes_of(NEWS).len()];
            server.reply(&format!("{}.{TARGET}", digest(&recipes_of(NEWS))), Reply::Body(changed));
            server.origin()
        }),
        ("no such target", Failure::Refused, |device, server| {
            under_another_root(device, server, "current")
        }),
        ("clock behind", Failure::Clock, |device, server| {
            let mut state = device.state_of_trust();
            state["time"] = "2999-01-01T00:00:00Z".into();
            fs::write(device.trust().join("trust.json"), state.to_string()).expect("the trust state is written");
            server.origin()
        }),
        ("no lock file", Failure::Storage, |device, server| {
            blocked(device.trust().join("lock"));
            server.origin()
        }),
        ("a held lock", Failure::Storage, |device, server| {
            std::mem::forget(Store::new(device.trust()).lock().expect("another process locks the store"));
            server.origin()
        }),
        ("no room for the file", Failure::Storage, |device, server| {
            blocked(device.line().join(format!("{}.tmp", name_of(FIRST))));
            server.serve(FIRST_AGAIN);
            server.origin()
        }),
        ("no room for state.json", Failure::Storage, |device, server| {
            blocked(device.line().join("state.json.tmp"));
            server.origin()
        }),
    ];

    #[test]
    fn each_failure_has_its_word_and_keeps_the_last_good_file() {
        let seen: Vec<(&str, Option<Failure>, bool)> = FAILURES
            .iter()
            .map(|(name, _, prepare)| {
                let server = Server::new(NEWS);
                let (device, good) = Device::at(&server);
                let failed = refreshed(&device.starts(prepare(&device, &server)));
                (*name, failed.failure, last_good(&failed) == last_good(&good))
            })
            .collect();
        assert_eq!(seen, FAILURES.map(|(name, failure, _)| (name, Some(failure), true)));
    }

    #[test]
    fn a_run_that_passes_removes_the_failure() {
        let server = Server::new(FIRST);
        let device = Device::new();
        let recipes = device.starts(server.origin());
        server.reply("timestamp.json", Reply::Status(500));
        assert_eq!(refreshed(&recipes).failure, Some(Failure::Offline));
        server.serve(FIRST);
        assert_eq!(contents(&passed(&recipes)), recipes_of(FIRST));
    }

    #[test]
    fn an_app_that_ends_between_the_trust_state_and_the_file_loads_the_file_in_its_next_run() {
        let server = Server::new(FIRST);
        let (device, _) = Device::at(&server);
        server.serve(NEWS);
        server.reply(&format!("{}.{TARGET}", digest(&recipes_of(NEWS))), Reply::Status(500));
        assert_eq!(contents(&refreshed(&device.starts(server.origin()))), recipes_of(FIRST));
        assert_eq!(device.state_of_trust().pointer("/timestamp/signed/version"), Some(&json!(1001)));
        server.serve(NEWS);
        assert_eq!(contents(&passed(&device.starts(server.origin()))), recipes_of(NEWS));
    }

    #[test]
    fn a_silent_server_ends_a_run_within_its_limits_and_the_next_run_works() {
        let each_try = Limits {
            attempt: Duration::from_secs(1),
            ..PATIENT
        };
        let whole_run = Limits {
            attempt: Duration::from_secs(900),
            run: Duration::from_secs(3),
            ..PATIENT
        };
        for (limits, tries) in [(each_try, 2), (whole_run, 1)] {
            let server = Server::new(FIRST);
            let device = Device::new();
            let recipes = device.starts(Origin { limits, ..server.origin() });
            let silence = server.silence.lock().expect("the server falls silent");
            let started = Instant::now();
            assert_eq!(refreshed(&recipes).failure, Some(Failure::Offline));
            assert!(started.elapsed() < Duration::from_secs(10), "{limits:?}: {:?}", started.elapsed());
            assert_eq!(server.asked(".json"), tries, "{limits:?}");
            drop(silence);
            assert_eq!(contents(&passed(&recipes)), recipes_of(FIRST));
        }
    }

    #[test]
    fn the_product_limits_carry_the_plan_values() {
        let seconds = Duration::from_secs;
        let Limits {
            connect,
            attempt,
            repeats,
            run,
        } = Limits::PRODUCT;
        assert_eq!((connect, attempt, repeats, run, MOST), (seconds(10), seconds(30), 1, seconds(240), 32_000_000));
    }

    #[test]
    fn a_debug_build_reads_line_1_from_the_address_of_the_fixtures() {
        let Origin { line, repository, limits, .. } = Origin::built_in();
        assert_eq!((line, limits), (1, Limits::PRODUCT));
        assert_eq!(repository.metadata.as_str(), "http://127.0.0.1:31812/metadata/");
        assert_eq!(repository.targets.as_str(), "http://127.0.0.1:31812/targets/");
    }

    #[test]
    fn a_refresh_without_news_loads_no_file_and_moves_the_date() {
        let server = Server::new(FIRST);
        let (device, first) = Device::at(&server);
        thread::sleep(Duration::from_millis(5));
        let second = passed(&device.starts(server.origin()));
        assert_eq!(server.asked(TARGET), 1);
        assert_eq!(path(&second), path(&first));
        assert!(second.checked_at > first.checked_at);
    }

    #[test]
    fn a_damaged_or_missing_file_is_loaded_again() {
        for damage in [|file: &Path| fs::write(file, b"{"), |file: &Path| fs::remove_file(file)] {
            let server = Server::new(FIRST);
            let (device, state) = Device::at(&server);
            damage(&path(&state)).expect("the file is damaged");
            assert_eq!(contents(&passed(&device.starts(server.origin()))), recipes_of(FIRST));
        }
    }

    #[test]
    fn a_damaged_trust_state_is_moved_aside_and_the_same_run_passes() {
        for damaged in ["{", r#"{"root":{}}"#] {
            let server = Server::new(FIRST);
            let (device, _) = Device::at(&server);
            fs::write(device.trust().join("trust.json"), damaged).expect("the trust state is damaged");
            server.serve(NEWS);
            assert_eq!(contents(&passed(&device.starts(server.origin()))), recipes_of(NEWS));
            assert_eq!(device.state_of_trust().pointer("/timestamp/signed/version"), Some(&json!(1001)));
            let aside = fs::read_to_string(device.trust().join("trust.json.damaged"));
            assert_eq!(aside.expect("the damaged state stays"), damaged);
        }
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "the storage test runs this as its child process"]
    fn limited() {
        let place = PathBuf::from(env::var_os(PLACE).expect("the parent test names the place"));
        let port = env::var(PORT).expect("the parent test names the port").parse().expect("a port");
        let room = env::var(ROOM).expect("the parent test names the room").parse().expect("a number");
        let limit = libc::rlimit {
            rlim_cur: room,
            rlim_max: room,
        };
        unsafe {
            libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
            assert_eq!(libc::setrlimit(libc::RLIMIT_FSIZE, &raw const limit), 0);
        }
        let recipes = Recipes::new(&place, origin(port, REGISTRY_ROOT));
        assert_eq!(refreshed(&recipes).failure, Some(Failure::Storage));
    }

    #[cfg(unix)]
    fn fails_with_room_for(bytes: &str, device: &Device, server: &Server) {
        let status = Command::new(env::current_exe().expect("the test binary"))
            .args(["--exact", "registry::tests::limited", "--ignored", "--test-threads=1"])
            .envs([
                (PLACE, device.0.path().as_os_str()),
                (PORT, server.port.to_string().as_ref()),
                (ROOM, bytes.as_ref()),
            ])
            .stdout(Stdio::null())
            .status()
            .expect("the child runs");
        assert!(status.success(), "a run with room for {bytes} bytes is no storage failure");
    }

    #[cfg(unix)]
    #[test]
    fn an_empty_device_on_a_full_disk_is_a_storage_failure() {
        fails_with_room_for("0", &Device::new(), &Server::new(FIRST));
    }

    #[cfg(unix)]
    #[test]
    fn a_disk_without_room_is_a_storage_failure_and_keeps_the_whole_trust_state() {
        let server = Server::new(FIRST);
        let (device, _) = Device::at(&server);
        let before = device.state_of_trust();
        fails_with_room_for("1024", &device, &server);
        assert_eq!(device.state_of_trust(), before);
        assert!(!device.trust().join("trust.json.damaged").exists());
    }

    fn signed<T: Role + DeserializeOwned>(key: &Ed25519KeyPair, kind: &str, version: u64, fields: &Value) -> Vec<u8> {
        let mut body = json!({ "_type": kind, "spec_version": "1.0.0", "version": version, "expires": "2100-01-01T00:00:00Z" });
        body.as_object_mut().expect("an object").extend(fields.as_object().expect("an object").clone());
        let role: T = serde_json::from_value(body.clone()).expect("a role");
        let signature = key.sign(&role.canonical_form().expect("the canonical text"));
        serde_json::to_vec(&json!({ "signed": body, "signatures": [{ "keyid": key_id(key), "sig": hex(signature.as_ref()) }] })).expect("JSON")
    }

    fn key_id(key: &Ed25519KeyPair) -> String {
        hex(&key.tuf_key().key_id().expect("a key id"))
    }

    fn root_1500(key: &Ed25519KeyPair) -> Vec<u8> {
        let role = json!({ "keyids": [key_id(key)], "threshold": 1 });
        let roles = json!({ "root": role, "targets": role, "snapshot": role, "timestamp": role });
        let fields = json!({ "consistent_snapshot": true, "keys": { key_id(key): key.tuf_key() }, "roles": roles });
        signed::<Root>(key, "root", 1500, &fields)
    }

    fn serve_signed(server: &Server, key: &Ed25519KeyPair, version: u64, recipes: &[u8]) {
        let hash = digest(recipes);
        let listed = json!({ "targets": { TARGET: { "length": recipes.len(), "hashes": { "sha256": hash } } } });
        let snapshot = json!({ "meta": { "targets.json": { "version": version } } });
        let timestamp = json!({ "meta": { "snapshot.json": { "version": version } } });
        for (name, body) in [
            (format!("{version}.targets.json"), signed::<Targets>(key, "targets", version, &listed)),
            (format!("{version}.snapshot.json"), signed::<Snapshot>(key, "snapshot", version, &snapshot)),
            ("timestamp.json".into(), signed::<Timestamp>(key, "timestamp", version, &timestamp)),
            (format!("{hash}.{TARGET}"), recipes.to_vec()),
        ] {
            server.reply(&name, Reply::Body(body));
        }
    }

    #[test]
    fn a_line_with_root_1500_and_the_next_line_keep_to_their_own_folders() {
        let key = Ed25519KeyPair::generate().expect("a key");
        let root: Value = serde_json::from_slice(&root_1500(&key)).expect("JSON");
        let device = Device::new();
        fs::create_dir_all(device.trust()).expect("the folder of line 1");
        fs::write(device.trust().join("trust.json"), json!({ "root": root }).to_string()).expect("the state of line 1");
        let (old, new) = (Server::new(FIRST), Server::new(FIRST));
        serve_signed(&old, &key, 1, b"recipes of line 1");
        let line_1 = device.starts(old.origin());
        let line_2 = device.starts(Origin { line: 2, ..new.origin() });
        for _ in 0..2 {
            let (one, two) = (passed(&line_1), passed(&line_2));
            assert_eq!((one.line, contents(&one)), (1, b"recipes of line 1".to_vec()));
            assert_eq!((two.line, contents(&two)), (2, recipes_of(FIRST)));
        }
        assert_eq!(Store::new(device.trust()).root_version().expect("the state of line 1"), Some(1500));
    }

    fn serve_deep_timestamp(server: &Server, key: &Ed25519KeyPair, version: u64, depth: u32) {
        let note = (0..depth).fold(json!(1), |inner, _| Value::Array(vec![inner]));
        let fields = json!({ "meta": { "snapshot.json": { "version": 2 } }, "note": note });
        server.reply("timestamp.json", Reply::Body(signed::<Timestamp>(key, "timestamp", version, &fields)));
    }

    fn at_release_2(server: &Server, key: &Ed25519KeyPair) -> Device {
        let device = Device::new();
        fs::write(device.0.path().join(SHIPPED), root_1500(key)).expect("the root of the test");
        serve_signed(server, key, 2, b"release 2");
        passed(&device.starts(origin_of(device.0.path(), server.port)));
        device
    }

    fn first_refused_depth() -> u32 {
        static FOUND: OnceLock<u32> = OnceLock::new();
        *FOUND.get_or_init(|| {
            let (server, key) = (Server::new(FIRST), Ed25519KeyPair::generate().expect("a key"));
            let device = at_release_2(&server, &key);
            let (mut passes, mut refused) = (0, 1024);
            for version in 3.. {
                if refused - passes == 1 {
                    break;
                }
                let depth = u32::midpoint(passes, refused);
                serve_deep_timestamp(&server, &key, version, depth);
                match refreshed(&device.starts(origin_of(device.0.path(), server.port))).failure {
                    None => passes = depth,
                    Some(_) => refused = depth,
                }
            }
            refused
        })
    }

    #[test]
    fn a_deep_timestamp_opens_no_way_back_to_an_older_release() {
        let refused = first_refused_depth();
        let (server, key) = (Server::new(FIRST), Ed25519KeyPair::generate().expect("a key"));
        let device = at_release_2(&server, &key);
        for (depth, failure) in [(refused, Some(Failure::Refused)), (refused + 1, Some(Failure::Refused)), (refused - 1, None)] {
            let next = || refreshed(&device.starts(origin_of(device.0.path(), server.port)));
            serve_signed(&server, &key, 2, b"release 2");
            serve_deep_timestamp(&server, &key, 3, depth);
            let deep = next();
            serve_signed(&server, &key, 1, b"release 1");
            let replay = next();
            assert_eq!((deep.failure, replay.failure), (failure, Some(Failure::Refused)), "{depth} levels");
            assert_eq!(contents(&replay), b"release 2");
            assert!(!device.trust().join("trust.json.damaged").exists());
        }
    }

    #[test]
    fn the_deepest_timestamp_that_passes_is_read_again_by_the_next_start() {
        let depth = first_refused_depth() - 1;
        let (server, key) = (Server::new(FIRST), Ed25519KeyPair::generate().expect("a key"));
        let device = at_release_2(&server, &key);
        serve_deep_timestamp(&server, &key, 3, depth);
        for _ in 0..2 {
            assert_eq!(contents(&passed(&device.starts(origin_of(device.0.path(), server.port)))), b"release 2");
            assert_eq!(Store::new(device.trust()).root_version().expect("the state is readable"), Some(1500));
            assert!(!device.trust().join("trust.json.damaged").exists());
        }
    }

    const SHIPPED: &str = "shipped-root.json";
    const MOST_KILLS: u32 = 60;

    fn origin_of(device: &Path, port: u16) -> Origin {
        Origin {
            root: fs::read(device.join(SHIPPED)).expect("the root of the test"),
            ..origin(port, REGISTRY_ROOT)
        }
    }

    #[test]
    fn a_file_at_the_limit_arrives_whole_and_a_larger_one_is_left_out() {
        let key = Ed25519KeyPair::generate().expect("a key");
        let device = Device::new();
        let server = Server::new(FIRST);
        fs::write(device.0.path().join(SHIPPED), root_1500(&key)).expect("the root of the test");
        let recipes = device.starts(origin_of(device.0.path(), server.port));
        let most = vec![b'n'; usize::try_from(MOST).expect("a length")];
        serve_signed(&server, &key, 1, &most);
        assert!(contents(&passed(&recipes)) == most, "the file has other bytes");
        serve_signed(&server, &key, 2, &[most.as_slice(), b"n"].concat());
        let state = refreshed(&recipes);
        assert!(state.failure.is_some(), "a file above the limit is no failure");
        assert!(contents(&state) == most, "the last good file is gone");
    }

    #[test]
    #[ignore = "the kill test runs this as its child process"]
    fn killed() {
        let device = PathBuf::from(env::var_os(PLACE).expect("the parent test names the place"));
        let port = env::var(PORT).expect("the parent test names the port").parse().expect("a port");
        refreshed(&Recipes::new(&device, origin_of(&device, port)));
    }

    fn kill_a_run(device: &Path, port: u16, pause: Duration, reached: impl Fn() -> bool) {
        let mut child = Command::new(env::current_exe().expect("the test binary"))
            .args(["--exact", "registry::tests::killed", "--ignored", "--test-threads=1"])
            .envs([(PLACE, device.as_os_str()), (PORT, port.to_string().as_ref())])
            .stdout(Stdio::null())
            .spawn()
            .expect("the child runs");
        let started = Instant::now();
        while !reached() {
            assert!(started.elapsed() < WITHIN, "the child writes no file");
            thread::yield_now();
        }
        thread::sleep(pause);
        child.kill().expect("the child is killed");
        child.wait().expect("the child ends");
    }

    fn random_pause() -> Duration {
        let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).expect("a time");
        Duration::from_micros(u64::from(now.subsec_nanos()) / 100 % 30_000)
    }

    fn is_part(length: u64, whole: usize) -> bool {
        !cfg!(target_os = "linux") || (length > 0 && length < whole as u64)
    }

    fn copy(from: &Path, to: &Path) {
        fs::create_dir_all(to).expect("a folder");
        for entry in fs::read_dir(from).expect("the folder exists") {
            let entry = entry.expect("an entry");
            let place = to.join(entry.file_name());
            if entry.path().is_dir() {
                copy(&entry.path(), &place);
            } else {
                fs::copy(entry.path(), place).expect("a copied file");
            }
        }
    }

    #[test]
    fn a_killed_app_keeps_a_whole_file_and_its_next_run_loads_the_news() {
        let key = Ed25519KeyPair::generate().expect("a key");
        let (first, news) = (b"the first recipes".to_vec(), vec![b'n'; 4_000_000]);
        let test_binary = env::current_exe().expect("the test binary");
        let on_disk = test_binary.parent().expect("the folder of the test binary");
        let device = Device(tempfile::tempdir_in(on_disk).expect("a temporary directory"));
        let (place, registry, saved) = (device.0.path(), device.0.path().join("registry"), device.0.path().join("saved"));
        let file = device.line().join(format!("{}.json", digest(&news)));
        let temporary = file.with_extension("json.tmp");
        fs::write(place.join(SHIPPED), root_1500(&key)).expect("the root of the test");
        let server = Server::new(FIRST);
        let starts = || device.starts(origin_of(place, server.port));
        serve_signed(&server, &key, 1, &first);
        let good = passed(&starts());
        copy(&registry, &saved);
        serve_signed(&server, &key, 2, &news);

        let begun = || temporary.exists() || file.exists();
        let (mut kills, mut parts, mut unnamed) = (0, 0, 0);
        while parts < 3 || unnamed < 1 {
            assert!(
                kills < MOST_KILLS,
                "{kills} kills left a part of the file {parts} times and a file that state.json does not name {unnamed} times"
            );
            fs::remove_dir_all(&registry).expect("the folder of the last round");
            copy(&saved, &registry);
            match kills % 4 {
                0 | 2 if unnamed < 1 => kill_a_run(place, server.port, Duration::ZERO, || file.exists()),
                3 => kill_a_run(place, server.port, random_pause(), begun),
                _ => kill_a_run(place, server.port, Duration::ZERO, begun),
            }
            kills += 1;
            parts += u32::from(fs::metadata(&temporary).is_ok_and(|part| is_part(part.len(), news.len())));

            let app = starts();
            let shown = app.state();
            let kept = last_good(&shown) == last_good(&good);
            unnamed += u32::from(kept && file.exists());
            assert!(!file.exists() || fs::read(&file).expect("the news") == news, "a part has the name of the file");
            assert!(contents(&shown) == if kept { first.as_slice() } else { news.as_slice() });
            assert!(contents(&passed(&app)) == news);
            assert!(device.files().iter().all(|name| !name.ends_with(".tmp")), "{:?}", device.files());
        }
        println!("{kills} kills, {parts} with a part of the file, {unnamed} between the file and state.json");
    }

    #[test]
    fn a_part_of_a_file_that_the_registry_no_longer_names_goes_with_the_next_run() {
        let server = Server::new(FIRST);
        let (device, _) = Device::at(&server);
        fs::write(device.line().join(format!("{}.tmp", name_of(NEWS))), b"{").expect("a killed run left a part");
        passed(&device.starts(server.origin()));
        assert_eq!(device.files(), [name_of(FIRST)]);
    }

    #[test]
    fn a_new_file_leaves_the_open_one_whole() {
        let server = Server::new(FIRST);
        let device = Device::new();
        let recipes = device.starts(server.origin());
        let old = path(&passed(&recipes));
        let mut open = fs::File::open(&old).expect("the engine opens the file");
        server.serve(NEWS);
        let new = passed(&recipes);
        let mut read = Vec::new();
        open.read_to_end(&mut read).expect("the open file reads");
        assert_eq!(read, recipes_of(FIRST));
        assert_eq!(fs::read(&old).expect("the old file stays"), recipes_of(FIRST));
        assert_eq!(contents(&new), recipes_of(NEWS));
    }

    #[test]
    fn a_whole_file_that_comes_back_is_not_written_again() {
        let server = Server::new(FIRST);
        let device = Device::new();
        let recipes = device.starts(server.origin());
        let file = path(&passed(&recipes));
        let written = || fs::metadata(&file).and_then(|metadata| metadata.modified()).expect("the file exists");
        let before = written();
        for scenario in [NEWS, FIRST_AGAIN] {
            server.serve(scenario);
            assert_eq!(contents(&passed(&recipes)), recipes_of(scenario));
        }
        assert_eq!(written(), before);
    }

    #[test]
    fn a_new_start_shows_the_last_good_file_without_a_run_and_its_first_run_removes_older_files() {
        let server = Server::new(FIRST);
        let device = Device::new();
        let recipes = device.starts(server.origin());
        passed(&recipes);
        server.serve(NEWS);
        let good = passed(&recipes);
        let mut both = [name_of(FIRST), name_of(NEWS)];
        both.sort();
        let asked = server.asked("");
        let started = device.starts(server.origin());
        let shown = started.state();
        assert_eq!((last_good(&shown), shown.running, shown.failure), (last_good(&good), false, None));
        assert_eq!((device.files(), server.asked("")), (both.to_vec(), asked));
        passed(&started);
        assert_eq!(device.files(), [name_of(NEWS)]);
    }
}
