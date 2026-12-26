use aws_lc_rs::digest::{SHA256, digest};
use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::rsa::KeySize;
use aws_lc_rs::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, Ed25519KeyPair, KeyPair, RsaKeyPair};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::stream;
use ownmcp_trust::{Document, Error, Repository, Store, Wanted, document, key as updater_key};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use std::{env, fs, thread};
use tough::schema::key::Key;
use tough::schema::{Role, Root, Snapshot, Targets, Timestamp};
use tough::sign::Sign as _;
use tough::{Bytes, FilesystemTransport, Transport, TransportError, TransportErrorKind, TransportStream, async_trait};
use url::Url;

const NAME: &str = "recipes.json";
const MOST: u64 = 4_000_000;
const FIRST: &str = "{\"format\":1,\"recipes\":[],\"withdrawn\":[]}\n";
const NEWS: &str =
    "{\"format\":1,\"recipes\":[],\"withdrawn\":[{\"id\":\"fixture\",\"from\":\"1.0.0\",\"through\":\"1.0.3\",\"reason\":\"Synthetic: Zoë’s entry\"}]}\n";
const PLACE: &str = "OWNMCP_TRUST_REGISTRY_PLACE";
const LIMIT: &str = "OWNMCP_TRUST_REGISTRY_LIMIT";

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(4)
        .expect("the crate sits four levels below the repository")
        .join("release/tuf/fixtures")
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn sha256(bytes: &[u8]) -> String {
    hex(digest(&SHA256, bytes).as_ref())
}

fn block_on<T>(cycle: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime")
        .block_on(async { tokio::time::timeout(Duration::from_secs(30), cycle).await.expect("the refresh ends") })
}

#[derive(Debug, Clone, Default)]
struct Recorded {
    fetched: Arc<Mutex<Vec<String>>>,
    broken: Option<&'static str>,
}

#[async_trait]
impl Transport for Recorded {
    async fn fetch(&self, url: Url) -> Result<TransportStream, TransportError> {
        let name = url.path().rsplit('/').next().unwrap_or_default().to_owned();
        self.fetched.lock().expect("the record").push(name.clone());
        if self.broken.is_some_and(|broken| name.ends_with(broken)) {
            return Err(TransportError::new(TransportErrorKind::Other, url));
        }
        FilesystemTransport.fetch(url).await
    }
}

impl Recorded {
    fn targets(&self) -> usize {
        self.fetched.lock().expect("the record").iter().filter(|name| name.ends_with(NAME)).count()
    }
}

fn read(place: &Path, root: &str, scenario: &str, transport: &Recorded, wanted: Wanted<'_>) -> Result<Document, Error> {
    let directory = fixtures().join(scenario);
    let folder = |name: &str| Url::from_directory_path(directory.join(name)).expect("an absolute path");
    let repository = Repository {
        metadata: folder("metadata"),
        targets: folder("targets"),
    };
    let shipped = fs::read(fixtures().join(root)).expect("the shipped root exists");
    block_on(document(&Store::new(place), &shipped, transport.clone(), &repository, wanted))
}

fn recipes(known: Option<&str>) -> Wanted<'_> {
    Wanted { name: NAME, most: MOST, known }
}

struct Device(tempfile::TempDir);

impl Device {
    fn new() -> Self {
        Self(tempfile::tempdir().expect("a temporary directory"))
    }

    fn at(scenario: &str) -> Self {
        let device = Self::new();
        device.refresh(scenario).expect("the first state verifies");
        device
    }

    fn state(&self) -> PathBuf {
        self.0.path().join("trust.json")
    }

    fn store(&self) -> Store {
        Store::new(self.0.path())
    }

    fn refresh(&self, scenario: &str) -> Result<Document, Error> {
        self.refresh_over(scenario, &Recorded::default(), None)
    }

    fn refresh_over(&self, scenario: &str, transport: &Recorded, known: Option<&str>) -> Result<Document, Error> {
        read(self.0.path(), "registry-root.json", scenario, transport, recipes(known))
    }
}

fn versions(state: &Path) -> [u64; 3] {
    let bytes = fs::read(state).expect("the trust state exists");
    let value: Value = serde_json::from_slice(&bytes).expect("the trust state is whole");
    ["root", "timestamp", "snapshot"].map(|role| {
        value
            .pointer(&format!("/{role}/signed/version"))
            .and_then(Value::as_u64)
            .expect("the trust state has each version")
    })
}

fn new(text: &str) -> Document {
    Document::New {
        bytes: text.into(),
        sha256: sha256(text.as_bytes()),
    }
}

fn older(result: &Result<Document, Error>) -> bool {
    matches!(result, Err(Error::Tough(inner)) if matches!(**inner, tough::error::Error::VerifyMetadata { .. } | tough::error::Error::OlderMetadata { .. }))
}

#[test]
fn a_registry_under_a_p256_root_yields_the_exact_bytes_of_its_file() {
    let device = Device::new();
    assert_eq!(device.refresh("registry-first").expect("the registry verifies"), new(FIRST));
    assert_eq!(versions(&device.state()), [1, 1000, 1000]);
}

#[test]
fn a_known_hash_loads_nothing_and_a_new_one_loads_the_new_file() {
    let device = Device::at("registry-first");
    let known = sha256(FIRST.as_bytes());
    let (quiet, busy) = (Recorded::default(), Recorded::default());
    let same = device.refresh_over("registry-first", &quiet, Some(&known)).expect("the same state verifies");
    let other = device.refresh_over("registry-news", &busy, Some(&known)).expect("the next state verifies");
    assert_eq!((same, quiet.targets()), (Document::Unchanged, 0));
    assert_eq!((other, busy.targets()), (new(NEWS), 1));
}

#[test]
fn a_broken_download_keeps_the_new_versions_and_the_next_refresh_loads_the_file() {
    let device = Device::at("registry-first");
    let known = sha256(FIRST.as_bytes());
    let broken = Recorded {
        broken: Some(NAME),
        ..Recorded::default()
    };
    device
        .refresh_over("registry-news", &broken, Some(&known))
        .expect_err("the download of the file breaks");
    assert_eq!(versions(&device.state()), [1, 1001, 1001]);
    let next = device.refresh_over("registry-news", &Recorded::default(), Some(&known));
    assert_eq!(next.expect("the next refresh loads the file"), new(NEWS));
}

#[test]
fn a_file_over_the_limit_is_refused_before_its_download() {
    let device = Device::at("registry-first");
    let transport = Recorded::default();
    let error = device
        .refresh_over("registry-large", &transport, None)
        .expect_err("the file is one byte too large");
    assert!(
        matches!(
            error,
            Error::TooLarge {
                most: MOST,
                length: 4_000_001,
                ..
            }
        ),
        "{error}"
    );
    assert_eq!(transport.targets(), 0);
}

#[test]
fn a_file_that_only_a_delegated_role_lists_is_no_target() {
    let device = Device::new();
    let wanted = Wanted {
        name: "updater/minisign.pub",
        ..recipes(None)
    };
    let error = read(device.0.path(), "root.json", "delegated-key", &Recorded::default(), wanted).expect_err("the top role lists no such file");
    assert!(matches!(error, Error::NoTarget(_)), "{error}");
}

#[test]
fn a_new_root_with_one_of_two_signatures_is_refused() {
    let device = Device::at("registry-first");
    let error = device.refresh("registry-one-signature").expect_err("one root key is not enough");
    assert!(matches!(error, Error::Tough(_)), "{error}");
    assert_eq!(versions(&device.state()), [1, 1000, 1000]);
}

#[test]
fn a_replaced_online_key_starts_its_versions_again_and_ends_the_old_state() {
    for (scenario, replaced) in [("registry-timestamp-key", [2, 2, 1000]), ("registry-snapshot-key", [2, 1001, 3])] {
        for interrupted in [false, true] {
            let device = Device::at("registry-first");
            if interrupted {
                let broken = Recorded {
                    broken: Some("timestamp.json"),
                    ..Recorded::default()
                };
                device.refresh_over(scenario, &broken, None).expect_err("the feed breaks after the new root");
                assert_eq!(device.store().root_version().expect("the store reads"), Some(2));
            }
            assert_eq!(device.refresh(scenario).expect("the new key verifies"), new(FIRST), "{scenario}");
            assert_eq!(versions(&device.state()), replaced, "{scenario}");
            let old = device.refresh("registry-first");
            assert!(older(&old), "{scenario}: {old:?}");
            assert_eq!(versions(&device.state()), replaced, "{scenario}");
        }
    }
}

#[test]
fn a_lock_held_for_a_moment_delays_a_refresh() {
    let device = Device::at("registry-first");
    let held = device.store().lock().expect("another process locks the store");
    let started = Instant::now();
    let release = thread::spawn(move || {
        thread::sleep(Duration::from_millis(200));
        drop(held);
    });
    device.refresh("registry-first").expect("the refresh waits for the lock");
    assert!(started.elapsed() >= Duration::from_millis(200));
    release.join().expect("the lock is released");
}

type Sign<'a> = &'a dyn Fn(&[u8]) -> Vec<u8>;

fn signed_by<T: Role + DeserializeOwned>(signers: &[(String, Sign<'_>)], body: &Value) -> Vec<u8> {
    let role: T = serde_json::from_value(body.clone()).expect("a role");
    let text = role.canonical_form().expect("the canonical text");
    let signatures: Vec<Value> = signers.iter().map(|(id, sign)| json!({ "keyid": id, "sig": hex(&sign(&text)) })).collect();
    serde_json::to_vec(&json!({ "signed": body, "signatures": signatures })).expect("JSON")
}

struct Signer {
    pair: Ed25519KeyPair,
    id: String,
}

impl Signer {
    fn new(key: &[u8]) -> Self {
        let pair = Ed25519KeyPair::from_pkcs8(key).expect("an Ed25519 key");
        let id = hex(&pair.tuf_key().key_id().expect("a key id"));
        Self { pair, id }
    }

    fn signed<T: Role + DeserializeOwned>(&self, body: &Value) -> Vec<u8> {
        signed_by::<T>(&[(self.id.clone(), &|text| self.pair.sign(text).as_ref().to_vec())], body)
    }

    fn body(kind: &str, version: u64, fields: &Value) -> Value {
        let mut body = json!({ "_type": kind, "spec_version": "1.0.0", "version": version, "expires": "2100-01-01T00:00:00Z" });
        let (Some(all), Some(own)) = (body.as_object_mut(), fields.as_object()) else {
            unreachable!("both are objects");
        };
        all.extend(own.clone());
        body
    }

    fn root(&self, version: u64) -> Vec<u8> {
        let role = json!({ "keyids": [self.id], "threshold": 1 });
        let fields = json!({
            "consistent_snapshot": true,
            "keys": { self.id.as_str(): self.pair.tuf_key() },
            "roles": { "root": role, "targets": role, "snapshot": role, "timestamp": role },
        });
        self.signed::<Root>(&Self::body("root", version, &fields))
    }

    fn feed(&self, version: u64) -> Feed {
        self.feed_with(version, &json!({}))
    }

    fn feed_with(&self, version: u64, more: &Value) -> Feed {
        let file = format!("synthetic recipes {version}");
        let digest = sha256(file.as_bytes());
        let mut targets = json!({ "targets": { NAME: { "length": file.len(), "hashes": { "sha256": digest } } } });
        if let (Some(all), Some(more)) = (targets.as_object_mut(), more.as_object()) {
            all.extend(more.clone());
        }
        let snapshot = self.signed::<Snapshot>(&Self::body(
            "snapshot",
            version,
            &json!({ "meta": { "targets.json": { "version": version } }, "padding": "x".repeat(1 << 13) }),
        ));
        let timestamp = json!({ "meta": { "snapshot.json": { "version": version, "length": snapshot.len(), "hashes": { "sha256": sha256(&snapshot) } } } });
        let root = root_of(version);
        Feed(Arc::new(HashMap::from([
            (format!("{root}.root.json"), self.root(root)),
            ("timestamp.json".into(), self.signed::<Timestamp>(&Self::body("timestamp", version, &timestamp))),
            (
                format!("{version}.targets.json"),
                self.signed::<Targets>(&Self::body("targets", version, &targets)),
            ),
            (format!("{version}.snapshot.json"), snapshot),
            (format!("{digest}.{NAME}"), file.into_bytes()),
        ])))
    }
}

fn memory() -> Repository {
    let base = Url::parse("memory://registry/").expect("a URL");
    Repository {
        metadata: base.join("metadata/").expect("a URL"),
        targets: base.join("targets/").expect("a URL"),
    }
}

fn first_under(root: &[u8], online: &Signer) -> Result<Document, Error> {
    let device = Device::new();
    block_on(document(&device.store(), root, online.feed(1), &memory(), recipes(None)))
}

fn key_id(key: &Value) -> String {
    hex(&serde_json::from_value::<Key>(key.clone()).expect("a key").key_id().expect("a key id"))
}

fn root_with(listed: &[(Value, Option<Sign<'_>>)], unlisted: &[Value], online: &Signer) -> Vec<u8> {
    let ids: Vec<String> = listed.iter().map(|(key, _)| key_id(key)).collect();
    let mut keys: serde_json::Map<String, Value> = listed
        .iter()
        .map(|(key, _)| key)
        .chain(unlisted)
        .map(|key| (key_id(key), key.clone()))
        .collect();
    keys.insert(online.id.clone(), json!(online.pair.tuf_key()));
    let one = json!({ "keyids": [online.id], "threshold": 1 });
    let fields = json!({
        "consistent_snapshot": true,
        "keys": keys,
        "roles": { "root": { "keyids": ids, "threshold": 2 }, "targets": one, "snapshot": one, "timestamp": one },
    });
    let signers: Vec<(String, Sign<'_>)> = ids.into_iter().zip(listed).filter_map(|(id, (_, sign))| Some((id, (*sign)?))).collect();
    signed_by::<Root>(&signers, &Signer::body("root", 1, &fields))
}

fn ed25519(public: &[u8]) -> Value {
    json!({ "keytype": "ed25519", "scheme": "ed25519", "keyval": { "public": hex(public) } })
}

fn p256(public: &str) -> Value {
    json!({ "keytype": "ecdsa", "scheme": "ecdsa-sha2-nistp256", "keyval": { "public": public } })
}

const ED25519_DER: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
const P256_DER: [u8; 26] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];

#[test]
fn an_odd_key_in_a_delegation_is_refused_too() {
    let random = SystemRandom::new();
    let online = Signer::new(Ed25519KeyPair::generate_pkcs8(&random).expect("a key").as_ref());
    let curve = curve_key(0);
    let compressed = [&[2], &curve.public_key().as_ref()[1..33]].concat();
    let odd = p256(&hex(&compressed));
    let id = key_id(&odd);
    let delegations = json!({ "delegations": { "keys": { id.as_str(): odd }, "roles": [] } });
    let device = Device::new();
    let feed = online.feed_with(1, &delegations);
    let read = block_on(document(&device.store(), &online.root(1), feed, &memory(), recipes(None)));
    assert!(matches!(read, Err(Error::KeyForm { .. })), "{read:?}");
    assert!(!device.state().exists());
}

fn curve_key(parity: u8) -> EcdsaKeyPair {
    std::iter::repeat_with(|| EcdsaKeyPair::generate(&ECDSA_P256_SHA256_ASN1_SIGNING).expect("a key"))
        .find(|pair| pair.public_key().as_ref()[64] & 1 == parity)
        .expect("every second key fits")
}

#[test]
fn one_root_key_under_two_texts_counts_once() {
    let random = SystemRandom::new();
    let online = Signer::new(Ed25519KeyPair::generate_pkcs8(&random).expect("a key").as_ref());
    let own = online.pair.public_key().as_ref();
    let by_own = |text: &[u8]| online.pair.sign(text).as_ref().to_vec();
    let der = [&ED25519_DER, own].concat();
    let root = root_with(&[(ed25519(own), Some(&by_own)), (ed25519(&der), Some(&by_own))], &[], &online);
    let read = first_under(&root, &online);
    assert!(matches!(read, Err(Error::KeyForm { .. })), "Ed25519 as DER: {read:?}");

    for parity in [0, 1] {
        let curve = curve_key(parity);
        let by_curve = |text: &[u8]| curve.sign(&random, text).expect("a signature").as_ref().to_vec();
        let point = curve.public_key().as_ref();
        let der = [&P256_DER, point].concat();
        let pem = format!("-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n", STANDARD.encode(&der));
        let compressed = [&[2 + parity], &point[1..33]].concat();
        let hybrid = [&[6 + parity], &point[1..]].concat();
        for (name, second, same_form) in [
            ("PEM", pem, true),
            ("DER", hex(&der), false),
            ("compressed", hex(&compressed), false),
            ("hybrid", hex(&hybrid), false),
        ] {
            let root = root_with(&[(p256(&hex(point)), Some(&by_curve)), (p256(&second), Some(&by_curve))], &[], &online);
            let read = first_under(&root, &online);
            let refused = if same_form {
                matches!(read, Err(Error::DuplicateKey { .. }))
            } else {
                matches!(read, Err(Error::KeyForm { .. }))
            };
            assert!(refused, "P-256 {name}, parity {parity}: {read:?}");
        }
    }
}

#[test]
fn a_root_with_one_odd_key_is_refused_although_two_holders_signed_it() {
    let random = SystemRandom::new();
    let online = Signer::new(Ed25519KeyPair::generate_pkcs8(&random).expect("a key").as_ref());
    let curve = curve_key(0);
    let point = curve.public_key().as_ref();
    let by_own = |text: &[u8]| online.pair.sign(text).as_ref().to_vec();
    let by_curve = |text: &[u8]| curve.sign(&random, text).expect("a signature").as_ref().to_vec();
    let holders: [(Value, Option<Sign<'_>>); 2] = [
        (ed25519(online.pair.public_key().as_ref()), Some(&by_own)),
        (p256(&hex(point)), Some(&by_curve)),
    ];
    first_under(&root_with(&holders, &[], &online), &online).expect("two holders are enough");

    let other = curve_key(1);
    let compressed = [&[3], &other.public_key().as_ref()[1..33]].concat();
    let mut beside = other.public_key().as_ref().to_vec();
    beside[64] ^= 1;
    let rsa = RsaKeyPair::generate(KeySize::Rsa2048).expect("a key").tuf_key();
    for (name, odd) in [
        ("compressed", p256(&hex(&compressed))),
        ("beside the curve", p256(&hex(&beside))),
        ("RSA", json!(rsa)),
    ] {
        let listed = [holders.as_slice(), &[(odd.clone(), None)]].concat();
        for root in [root_with(&listed, &[], &online), root_with(&holders, &[odd], &online)] {
            let read = first_under(&root, &online);
            assert!(matches!(read, Err(Error::KeyForm { .. })), "{name}: {read:?}");
        }
    }
}

fn root_of(version: u64) -> u64 {
    1 + version / 5
}

#[derive(Debug, Clone)]
struct Feed(Arc<HashMap<String, Vec<u8>>>);

#[async_trait]
impl Transport for Feed {
    async fn fetch(&self, url: Url) -> Result<TransportStream, TransportError> {
        let name = url.path().rsplit('/').next().unwrap_or_default();
        let bytes = self
            .0
            .get(name)
            .cloned()
            .ok_or_else(|| TransportError::new(TransportErrorKind::FileNotFound, &url))?;
        Ok(Box::pin(stream::iter([Ok(Bytes::from(bytes))])))
    }
}

fn child(name: &str, place: &Path, limit: &str) -> Child {
    Command::new(env::current_exe().expect("the test binary path"))
        .args(["--exact", name, "--ignored", "--test-threads=1"])
        .env(PLACE, place)
        .env(LIMIT, limit)
        .stdout(Stdio::null())
        .spawn()
        .expect("the child starts")
}

fn place() -> PathBuf {
    PathBuf::from(env::var_os(PLACE).expect("the parent test names the place"))
}

#[test]
#[ignore = "the kill test runs this refresh as its child process"]
fn refresher() {
    let place = place();
    let signer = Signer::new(&fs::read(place.join("key")).expect("the key of the parent test"));
    let repository = memory();
    let (store, state) = (Store::new(&place), place.join("trust.json"));
    let from = if state.exists() { versions(&state)[1] } else { 0 };
    for version in from + 1.. {
        let read = block_on(document(&store, &signer.root(1), signer.feed(version), &repository, recipes(None))).expect("the next state verifies");
        assert_eq!(read, new(&format!("synthetic recipes {version}")));
        fs::write(place.join("ready"), b"").expect("the child reports a refresh");
    }
}

fn wait_until(missing: &str, pause: Duration, done: impl Fn() -> bool) {
    let started = Instant::now();
    while !done() {
        assert!(started.elapsed() < Duration::from_secs(60), "{missing}");
        thread::sleep(pause);
    }
}

fn listed_state(place: &Path) -> Option<(u64, SystemTime)> {
    let mut entries = fs::read_dir(place).ok()?.filter_map(Result::ok);
    let metadata = entries.find(|entry| entry.file_name() == "trust.json")?.metadata().ok()?;
    Some((metadata.len(), metadata.modified().ok()?))
}

#[test]
fn a_killed_refresh_leaves_a_whole_state_and_no_lower_version() {
    let directory = tempfile::tempdir().expect("a temporary directory");
    let place = directory.path();
    let key = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).expect("a key");
    fs::write(place.join("key"), key.as_ref()).expect("the key is written");
    let mut last = [0; 3];
    for round in 0..200_u64 {
        let _ = fs::remove_file(place.join("ready"));
        let mut child = child("refresher", place, "");
        wait_until("the child never finished a refresh", Duration::from_millis(1), || place.join("ready").exists());
        if round % 2 == 0 {
            thread::sleep(Duration::from_millis(round * 7 % 60));
        } else {
            let before = listed_state(place);
            wait_until("the child never wrote the next state", Duration::ZERO, || listed_state(place) != before);
        }
        child.kill().expect("the child is killed");
        child.wait().expect("the child exits");
        let seen = versions(&place.join("trust.json"));
        assert!(
            last.iter().zip(seen).all(|(&before, after)| before <= after),
            "round {round}: {last:?}, then {seen:?}"
        );
        assert_eq!((seen[0], seen[1]), (root_of(seen[1]), seen[2]), "round {round}");
        last = seen;
    }
    assert!(last[1] >= 200, "{last:?}");
}

#[cfg(unix)]
#[test]
#[ignore = "the storage test runs this refresh as its child process"]
fn limited() {
    let bytes = env::var(LIMIT).expect("the parent test names the limit").parse().expect("a number");
    let limit = libc::rlimit {
        rlim_cur: bytes,
        rlim_max: bytes,
    };
    unsafe {
        libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
        assert_eq!(libc::setrlimit(libc::RLIMIT_FSIZE, &raw const limit), 0);
    }
    read(&place(), "registry-root.json", "registry-news", &Recorded::default(), recipes(None)).expect_err("the state does not fit");
}

#[cfg(unix)]
#[test]
fn a_state_without_room_leaves_the_old_one_whole_and_the_next_refresh_passes() {
    let device = Device::at("registry-first");
    let before = fs::read(device.state()).expect("the old state");
    let full = fs::metadata(Device::at("registry-news").state()).expect("the next state").len();
    for limit in [0, 1024, full - 32] {
        let status = child("limited", device.0.path(), &limit.to_string()).wait().expect("the child exits");
        assert!(status.success(), "{limit} bytes");
        assert_eq!(fs::read(device.state()).expect("the old state"), before, "{limit} bytes");
    }
    assert_eq!(device.refresh("registry-news").expect("there is room again"), new(NEWS));
}

fn update_feed(online: &Signer, version: u64, depth: u64) -> Feed {
    let minisign = fs::read(fixtures().join("current/targets/updater/minisign.pub")).expect("the updater key of the fixtures");
    let digest = sha256(&minisign);
    let updater = json!({ "length": minisign.len(), "hashes": { "sha256": digest }, "custom": { "keyId": "0807060504030201" } });
    let feed = online.feed_with(1, &json!({ "targets": { "updater/minisign.pub": updater } }));
    let mut files = HashMap::clone(&feed.0);
    files.insert("minisign.pub".into(), minisign);
    let timestamp: Value = serde_json::from_slice(&files["timestamp.json"]).expect("JSON");
    let mut body = timestamp["signed"].clone();
    body["version"] = version.into();
    body["note"] = (0..depth).fold(json!(1), |inner, _| Value::Array(vec![inner]));
    files.insert("timestamp.json".into(), online.signed::<Timestamp>(&body));
    Feed(Arc::new(files))
}

#[test]
fn an_update_refuses_a_timestamp_that_it_could_not_read_back_and_takes_the_next_one() {
    let online = Signer::new(Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).expect("a key").as_ref());
    let (root, device) = (online.root(1), Device::new());
    let check = |version, depth| block_on(updater_key(&device.store(), &root, update_feed(&online, version, depth), &memory()));
    let (refused, error) = (1..)
        .find_map(|depth| Some((depth, check(depth, depth).err()?)))
        .expect("some depth is too deep");
    assert!(matches!(error, Error::Unreadable(_)), "{refused} levels: {error}");
    assert_eq!(versions(&device.state()), [1, refused - 1, 1]);
    check(refused + 1, 1).expect("the next timestamp verifies");
    assert_eq!(versions(&device.state()), [1, refused + 1, 1]);
}
