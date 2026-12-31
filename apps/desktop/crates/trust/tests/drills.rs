use futures_util::stream::{self, StreamExt};
use ownmcp_trust::{Download, Error, Repository, Request, StagedTarget, Store, UpdaterKey, key, select};
use semver::Version;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tough::{Bytes, FilesystemTransport, Transport, TransportError, TransportErrorKind, TransportStream, async_trait};
use url::Url;

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(4)
        .expect("the crate sits four levels below the repository")
        .join("release/tuf/fixtures")
}

fn repository(scenario: &str) -> Repository {
    let directory = fixtures().join(scenario);
    Repository {
        metadata: Url::from_directory_path(directory.join("metadata")).expect("an absolute metadata path"),
        targets: Url::from_directory_path(directory.join("targets")).expect("an absolute targets path"),
    }
}

fn request(version: &str) -> Request {
    Request {
        channel: "stable".into(),
        system: "linux".into(),
        arch: "x86_64".into(),
        kind: "deb".into(),
        version: Version::parse(version).expect("a version"),
        file: format!("OwnMCP_{version}_amd64.deb"),
        installed: Version::new(0, 1, 0),
    }
}

#[derive(Debug)]
struct Selected {
    key: UpdaterKey,
    target: StagedTarget,
}

fn block_on<T>(cycle: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime")
        .block_on(async { tokio::time::timeout(Duration::from_secs(30), cycle).await.expect("the update cycle ends") })
}

fn shipped() -> Vec<u8> {
    fs::read(fixtures().join("root.json")).expect("the shipped root exists")
}

fn run_with(store: &Store, scenario: &str, transport: impl Transport + Clone + 'static, request: &Request) -> Result<Selected, Error> {
    let shipped = shipped();
    let repository = repository(scenario);
    block_on(async {
        let key = key(store, &shipped, transport.clone(), &repository).await?;
        let selected = select(store, &shipped, transport, &repository, request, &key, Download::Always).await?;
        let target = selected.staged.expect("the package was downloaded");
        Ok(Selected { key, target })
    })
}

fn run(store: &Store, scenario: &str, request: &Request) -> Result<Selected, Error> {
    run_with(store, scenario, FilesystemTransport, request)
}

#[derive(Debug, Clone, Copy)]
enum Successor {
    OneByteOverTheBound,
    NotFoundMidStream,
    BrokenMidStream,
    ForeignRootAsFourth,
}

#[derive(Debug, Clone, Copy)]
struct Faulty(Successor);

#[async_trait]
impl Transport for Faulty {
    async fn fetch(&self, url: Url) -> Result<TransportStream, TransportError> {
        let chunk = |bytes: Vec<u8>| Ok(Bytes::from(bytes));
        let failure = |kind| Err(TransportError::new(kind, url.as_str()));
        let name = url.path().rsplit('/').next().unwrap_or_default();
        Ok(match (self.0, name) {
            (Successor::ForeignRootAsFourth, "4.root.json") => {
                let foreign = fs::read(fixtures().join("duplicate-signer/metadata/2.root.json")).expect("the duplicate-signer root exists");
                Box::pin(stream::iter([chunk(foreign)]))
            }
            (Successor::OneByteOverTheBound, "2.root.json") => {
                Box::pin(stream::iter((0..16).map(move |_| chunk(vec![b' '; 1 << 16])).chain([chunk(vec![b' '])])).chain(stream::pending()))
            }
            (Successor::NotFoundMidStream, "2.root.json") => Box::pin(stream::iter([chunk(b"{".to_vec()), failure(TransportErrorKind::FileNotFound)])),
            (Successor::BrokenMidStream, "2.root.json") => Box::pin(stream::iter([chunk(b"{".to_vec()), failure(TransportErrorKind::Other)])),
            _ => FilesystemTransport.fetch(url.clone()).await?,
        })
    }
}

fn expired(error: &Error) -> bool {
    matches!(error, Error::Tough(inner) if matches!(**inner, tough::error::Error::ExpiredMetadata { .. }))
}

fn store() -> (tempfile::TempDir, Store) {
    let directory = tempfile::tempdir().expect("a temporary directory");
    let store = Store::new(directory.path().join("trust"));
    (directory, store)
}

#[test]
fn the_current_release_yields_the_authorized_key_and_the_staged_target() {
    let (_directory, store) = store();
    let selected = run(&store, "current", &request("0.2.0")).expect("the current release verifies");
    assert_eq!(selected.key.key_id, "0807060504030201");
    assert_eq!(
        fs::read(&selected.target.path).expect("the staged target"),
        b"synthetic OwnMCP 0.2.0 amd64 package\n"
    );
    assert_eq!(store.root_version().expect("the store reads"), Some(1));
}

#[derive(Debug, Clone, Copy)]
struct WithoutPackages;

#[async_trait]
impl Transport for WithoutPackages {
    async fn fetch(&self, url: Url) -> Result<TransportStream, TransportError> {
        if url.path().contains("/releases/") {
            return Err(TransportError::new(TransportErrorKind::Other, url.as_str()));
        }
        FilesystemTransport.fetch(url).await
    }
}

#[test]
fn a_package_that_is_already_here_or_not_wanted_is_named_without_a_download() {
    let (directory, store) = store();
    let (shipped, repository) = (shipped(), repository("current"));
    let authorized = block_on(key(&store, &shipped, FilesystemTransport, &repository)).expect("the current release verifies");
    let named = |version: &str, download: Download<'_>| {
        block_on(select(&store, &shipped, WithoutPackages, &repository, &request(version), &authorized, download))
            .map(|selected| (selected.sha256, selected.staged))
    };
    let (known, nothing) = named("0.2.0", Download::Never).expect("the signed list names the package");
    assert_eq!(nothing, None);
    assert_eq!(named("0.2.0", Download::Unless(&known)).expect("the same package"), (known, None));
    assert!(matches!(named("0.2.0", Download::Unless("another")), Err(Error::Tough(_))));
    assert!(matches!(named("0.3.0", Download::Never), Err(Error::Binding { field: "arch", .. })));
    assert!(fs::read_dir(directory.path().join("trust/staged")).map_or(true, |mut entries| entries.next().is_none()));
}

#[test]
fn a_target_whose_binding_names_another_architecture_fails() {
    let (_directory, store) = store();
    let error = run(&store, "current", &request("0.3.0")).expect_err("the binding differs");
    assert!(matches!(error, Error::Binding { field: "arch", .. }), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), Some(1));
}

#[test]
fn a_target_for_another_system_is_not_listed() {
    let (_directory, store) = store();
    let error = run(
        &store,
        "current",
        &Request {
            system: "windows".into(),
            ..request("0.2.0")
        },
    )
    .expect_err("no such target");
    assert!(matches!(error, Error::NoTarget(_)), "{error}");
}

#[test]
fn an_expired_timestamp_fails_and_commits_nothing() {
    let (_directory, store) = store();
    let error = run(&store, "expired", &request("0.2.0")).expect_err("the timestamp expired");
    assert!(expired(&error), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), None);
}

#[test]
fn a_release_that_is_not_newer_than_the_installed_one_fails() {
    let (_directory, store) = store();
    let error = run(
        &store,
        "current",
        &Request {
            installed: Version::new(0, 2, 0),
            ..request("0.2.0")
        },
    )
    .expect_err("superseded");
    assert!(matches!(error, Error::NotNewer { .. }), "{error}");
}

#[test]
fn an_older_timestamp_after_a_committed_one_fails() {
    let (_directory, store) = store();
    run(&store, "current", &request("0.2.0")).expect("the current release verifies");
    let error = run(&store, "rollback", &request("0.2.0")).expect_err("the timestamp went back");
    assert!(
        matches!(error, Error::Tough(ref inner) if matches!(**inner, tough::error::Error::OlderMetadata { .. })),
        "{error}"
    );
}

#[test]
fn a_target_whose_bytes_changed_fails() {
    let (_directory, store) = store();
    let error = run(&store, "changed-digest", &request("0.2.0")).expect_err("the digest differs");
    assert!(matches!(error, Error::Tough(_)), "{error}");
}

#[test]
fn targets_signed_by_an_unauthorized_key_fail_and_commit_nothing() {
    let (_directory, store) = store();
    let error = run(&store, "wrong-key", &request("0.2.0")).expect_err("the targets role does not verify");
    assert!(matches!(error, Error::Tough(_)), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), None);
}

#[test]
fn a_key_other_than_the_authorized_one_stages_nothing() {
    let (directory, store) = store();
    let shipped = shipped();
    let repository = repository("current");
    let authorized = block_on(key(&store, &shipped, FilesystemTransport, &repository)).expect("the current release verifies");
    let others = [
        UpdaterKey {
            pubkey: "another key".into(),
            ..authorized.clone()
        },
        UpdaterKey {
            key_id: "0102030405060708".into(),
            ..authorized
        },
    ];
    let errors = others.map(|other| {
        block_on(select(
            &store,
            &shipped,
            FilesystemTransport,
            &repository,
            &request("0.2.0"),
            &other,
            Download::Always,
        ))
        .map(|_| ())
    });
    assert!(errors.iter().all(|error| matches!(error, Err(Error::KeyChanged { .. }))), "{errors:?}");
    assert!(fs::read_dir(directory.path().join("trust/staged")).map_or(true, |mut entries| entries.next().is_none()));
}

#[test]
fn a_release_bound_to_another_updater_key_fails() {
    let (_directory, store) = store();
    let error = run(&store, "current", &request("0.4.0")).expect_err("the key ID differs");
    assert!(matches!(error, Error::Binding { field: "keyId", .. }), "{error}");
}

#[test]
fn an_updater_key_recorded_under_another_key_id_withdraws_the_key() {
    let (_directory, store) = store();
    let error = run(&store, "mislabeled-key", &request("0.2.0")).expect_err("the key ID differs");
    assert!(matches!(error, Error::KeyBinding { .. }) && error.withdraws_key(), "{error}");
}

#[test]
fn an_updater_key_from_a_delegated_role_is_not_authorized() {
    let (_directory, store) = store();
    let error = run(&store, "delegated-key", &request("0.2.0")).expect_err("only the top-level role authorizes the key");
    assert!(matches!(error, Error::NoUpdaterKey), "{error}");
}

#[test]
fn a_verified_withdrawal_of_the_key_keeps_its_rollback_floor() {
    let (_directory, store) = store();
    run(&store, "rollback", &request("0.2.0")).expect("timestamp 4 verifies");
    let withdrawn = block_on(key(&store, &shipped(), FilesystemTransport, &repository("delegated-key"))).expect_err("timestamp 5 authorizes no top-level key");
    let unverified = run(&store, "wrong-key", &request("0.2.0")).expect_err("the targets role does not verify");
    let replayed = run(&store, "rollback", &request("0.2.0")).expect_err("timestamp 4 is older than the verified timestamp 5");
    assert_eq!(
        (withdrawn.withdraws_key(), unverified.withdraws_key()),
        (true, false),
        "{withdrawn}, {unverified}"
    );
    assert!(matches!(replayed, Error::Tough(_)), "{replayed}");
}

#[test]
fn a_missing_intermediate_root_keeps_the_committed_root() {
    let (_directory, store) = store();
    run(&store, "current", &request("0.2.0")).expect("the current release verifies");
    let error = run(&store, "gap", &request("0.2.0")).expect_err("root 3 cannot be reached");
    assert!(matches!(error, Error::Tough(_)), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), Some(1));
}

#[test]
fn an_expired_intermediate_root_and_a_timestamp_signer_rotation_advance_the_chain() {
    let (_directory, store) = store();
    run(&store, "current", &request("0.2.0")).expect("the current release verifies");
    run(&store, "chain", &request("0.2.0")).expect("the chain to root 3 verifies after the rotation");
    assert_eq!(store.root_version().expect("the store reads"), Some(3));
}

#[test]
fn a_restart_resumes_from_the_committed_root() {
    let (_directory, store) = store();
    run(&store, "chain", &request("0.2.0")).expect("the chain to root 3 verifies");
    run(&store, "gap", &request("0.2.0")).expect("the committed root 3 verifies a repository without root 2");
}

#[test]
fn an_expired_timestamp_after_a_verified_chain_keeps_root_3_and_refuses_the_release() {
    let (_directory, store) = store();
    let error = run(&store, "chain-expired", &request("0.2.0")).expect_err("the timestamp expired after the chain advanced");
    assert!(expired(&error), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), Some(3));
}

#[test]
fn a_restart_after_a_failed_cycle_refuses_the_retired_timestamp_signer() {
    let (_directory, store) = store();
    run(&store, "chain-expired", &request("0.2.0")).expect_err("the timestamp expired after the chain advanced");
    let error = run(&store, "current", &request("0.2.0")).expect_err("root 3 retired the timestamp key of root 1");
    assert!(matches!(error, Error::Tough(_)), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), Some(3));
}

#[test]
fn a_failed_cycle_that_rotates_the_timestamp_signer_drops_both_rollback_records() {
    let (_directory, store) = store();
    run(&store, "snapshot-5", &request("0.2.0")).expect("snapshot 5 verifies under root 1");
    run(&store, "chain-expired", &request("0.2.0")).expect_err("the timestamp expired after the chain advanced");
    run(&store, "chain", &request("0.2.0")).expect("snapshot 1 verifies under root 3 without the snapshot 5 floor");
}

#[test]
fn a_rejected_root_after_the_verified_prefix_keeps_root_3() {
    let (_directory, store) = store();
    let error = run_with(&store, "chain", Faulty(Successor::ForeignRootAsFourth), &request("0.2.0")).expect_err("4.root.json is not signed by root 3");
    assert!(matches!(error, Error::Tough(_)), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), Some(3));
}

#[test]
fn a_failed_cycle_never_commits_a_root_that_lists_one_key_twice() {
    let (_directory, store) = store();
    let error = run(&store, "duplicate-expired", &request("0.2.0")).expect_err("root 2 lists one key twice");
    assert!(matches!(error, Error::DuplicateKey { .. }), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), None);
}

#[test]
fn a_target_shorter_than_its_signed_length_fails_and_leaves_no_staged_file() {
    let (directory, store) = store();
    let error = run(&store, "long-length", &request("0.2.0")).expect_err("the descriptor names one byte more");
    assert!(matches!(error, Error::Length { expected: 38, actual: 37 }), "{error}");
    let staged: Vec<_> = walk(&directory.path().join("trust/staged"));
    assert!(staged.is_empty(), "{staged:?}");
}

#[test]
fn a_download_removes_what_a_killed_one_left() {
    let (directory, store) = store();
    let staged = directory.path().join("trust/staged");
    fs::create_dir_all(&staged).expect("the folder of downloads");
    fs::write(staged.join(".tmpKilled"), b"half a package").expect("a partial file");
    let selected = run(&store, "current", &request("0.2.0")).expect("the current release verifies");
    assert_eq!(walk(&staged), [selected.target.path]);
}

fn walk(directory: &Path) -> Vec<PathBuf> {
    fs::read_dir(directory).map_or_else(
        |_| Vec::new(),
        |entries| {
            entries
                .filter_map(Result::ok)
                .flat_map(|entry| if entry.path().is_dir() { walk(&entry.path()) } else { vec![entry.path()] })
                .collect()
        },
    )
}

#[test]
fn a_numbered_root_one_byte_over_the_bound_fails_before_the_response_ends() {
    let (_directory, store) = store();
    let error = run_with(&store, "current", Faulty(Successor::OneByteOverTheBound), &request("0.2.0")).expect_err("root 2 exceeds 1 MiB");
    assert!(matches!(error, Error::Tough(_)), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), None);
}

#[test]
fn a_successor_root_not_found_mid_stream_loads_under_the_current_root() {
    let (_directory, store) = store();
    run_with(&store, "current", Faulty(Successor::NotFoundMidStream), &request("0.2.0")).expect("root 1 stays trusted");
    assert_eq!(store.root_version().expect("the store reads"), Some(1));
}

#[test]
fn a_successor_root_stream_that_breaks_midway_aborts_the_cycle() {
    let (_directory, store) = store();
    let error = run_with(&store, "current", Faulty(Successor::BrokenMidStream), &request("0.2.0")).expect_err("the root 2 response broke");
    assert!(matches!(error, Error::Tough(_)), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), None);
}

#[test]
fn a_root_listing_one_key_twice_is_refused_and_not_committed() {
    let (_directory, store) = store();
    let error = run(&store, "duplicate-signer", &request("0.2.0")).expect_err("root 2 lists one key twice");
    assert!(matches!(error, Error::DuplicateKey { .. }), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), None);
}

#[test]
fn a_second_writer_finds_the_store_busy() {
    let (_directory, store) = store();
    let _held = store.lock().expect("the first writer locks the store");
    let error = run(&store, "current", &request("0.2.0")).expect_err("the store is locked");
    assert!(matches!(error, Error::Busy), "{error}");
}
