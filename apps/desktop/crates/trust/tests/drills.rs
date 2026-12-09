use futures_util::stream::{self, StreamExt};
use ownmcp_trust::{Error, Repository, Request, Selected, Store, select};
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

fn run_with(store: &Store, scenario: &str, transport: impl Transport + 'static, request: &Request) -> Result<Selected, Error> {
    let shipped = fs::read(fixtures().join("root.json")).expect("the shipped root exists");
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime")
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(30), select(store, &shipped, transport, &repository(scenario), request))
                .await
                .expect("the update cycle ends")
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
}

#[derive(Debug, Clone, Copy)]
struct Faulty(Successor);

#[async_trait]
impl Transport for Faulty {
    async fn fetch(&self, url: Url) -> Result<TransportStream, TransportError> {
        if !url.path().ends_with("/2.root.json") {
            return FilesystemTransport.fetch(url).await;
        }
        let chunk = |bytes: Vec<u8>| Ok(Bytes::from(bytes));
        let failure = |kind| Err(TransportError::new(kind, url.as_str()));
        Ok(match self.0 {
            Successor::OneByteOverTheBound => {
                Box::pin(stream::iter((0..16).map(move |_| chunk(vec![b' '; 1 << 16])).chain([chunk(vec![b' '])])).chain(stream::pending()))
            }
            Successor::NotFoundMidStream => Box::pin(stream::iter([chunk(b"{".to_vec()), failure(TransportErrorKind::FileNotFound)])),
            Successor::BrokenMidStream => Box::pin(stream::iter([chunk(b"{".to_vec()), failure(TransportErrorKind::Other)])),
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
fn a_release_bound_to_another_updater_key_fails() {
    let (_directory, store) = store();
    let error = run(&store, "current", &request("0.4.0")).expect_err("the key ID differs");
    assert!(matches!(error, Error::Binding { field: "keyId", .. }), "{error}");
}

#[test]
fn an_updater_key_recorded_under_another_key_id_fails() {
    let (_directory, store) = store();
    let error = run(&store, "mislabeled-key", &request("0.2.0")).expect_err("the key ID differs");
    assert!(matches!(error, Error::Binding { field: "keyId", .. }), "{error}");
}

#[test]
fn an_updater_key_from_a_delegated_role_is_not_authorized() {
    let (_directory, store) = store();
    let error = run(&store, "delegated-key", &request("0.2.0")).expect_err("only the top-level role authorizes the key");
    assert!(matches!(error, Error::NoUpdaterKey), "{error}");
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
fn a_new_timestamp_signer_verifies_after_a_failed_cycle_committed_its_root() {
    let (_directory, store) = store();
    run(&store, "current", &request("0.2.0")).expect("the current release verifies");
    run(&store, "chain-expired", &request("0.2.0")).expect_err("the timestamp expired after the chain advanced");
    run(&store, "chain", &request("0.2.0")).expect("timestamp 1 of the new signer verifies under root 3");
}

#[test]
fn a_failed_cycle_never_commits_a_root_that_lists_one_key_twice() {
    let (_directory, store) = store();
    let error = run(&store, "duplicate-expired", &request("0.2.0")).expect_err("root 2 lists one key twice");
    assert!(matches!(error, Error::DuplicateKey { .. }), "{error}");
    assert_eq!(store.root_version().expect("the store reads"), None);
}

#[test]
fn a_target_shorter_than_its_signed_length_fails() {
    let (_directory, store) = store();
    let error = run(&store, "long-length", &request("0.2.0")).expect_err("the descriptor names one byte more");
    assert!(matches!(error, Error::Length { expected: 38, actual: 37 }), "{error}");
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
