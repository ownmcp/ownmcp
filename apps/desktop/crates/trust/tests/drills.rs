use ownmcp_trust::{Error, Repository, Request, Selected, Store, select};
use semver::Version;
use std::fs;
use std::path::{Path, PathBuf};
use tough::FilesystemTransport;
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

fn run(store: &Store, scenario: &str, request: &Request) -> Result<Selected, Error> {
    let shipped = fs::read(fixtures().join("root.json")).expect("the shipped root exists");
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime")
        .block_on(select(store, &shipped, FilesystemTransport, &repository(scenario), request))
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
    assert!(
        matches!(error, Error::Tough(ref inner) if matches!(**inner, tough::error::Error::ExpiredMetadata { .. })),
        "{error}"
    );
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
fn a_failed_cycle_commits_no_root() {
    let (_directory, store) = store();
    let error = run(&store, "chain-expired", &request("0.2.0")).expect_err("the timestamp expired after the chain advanced");
    assert!(
        matches!(error, Error::Tough(ref inner) if matches!(**inner, tough::error::Error::ExpiredMetadata { .. })),
        "{error}"
    );
    assert_eq!(store.root_version().expect("the store reads"), None);
}

#[test]
fn one_public_key_under_two_key_ids_counts_once() {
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
