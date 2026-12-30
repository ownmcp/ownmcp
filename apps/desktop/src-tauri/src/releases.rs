use crate::update::{Authorized, Refusal, STALL, TARGET, Trust};
use ownmcp_trust::{Repository, Request, StagedTarget, Store, UpdaterKey};
use semver::Version;
use std::path::PathBuf;
use std::time::Duration;
use tough::{HttpTransport, HttpTransportBuilder};
use url::Url;

pub const FIXTURE_ROOT: bool = cfg!(any(debug_assertions, feature = "fixture-root"));

#[cfg(not(feature = "update-drill"))]
mod source {
    pub const ROOT: &[u8] = if super::FIXTURE_ROOT {
        include_bytes!("../../../../release/tuf/fixtures/root.json")
    } else {
        include_bytes!("../../../../release/tuf/root.json")
    };
    pub const METADATA: &str = if super::FIXTURE_ROOT { "" } else { "https://ownmcp.dev/updates/metadata/" };
    pub const TARGETS: &str = if super::FIXTURE_ROOT { "" } else { "https://ownmcp.dev/updates/targets/" };
}

#[cfg(feature = "update-drill")]
mod source {
    pub const ROOT: &[u8] = include_bytes!(env!("OWNMCP_DRILL_ROOT"));
    pub const METADATA: &str = env!("OWNMCP_DRILL_METADATA");
    pub const TARGETS: &str = env!("OWNMCP_DRILL_TARGETS");
}

pub const fn placeholder(root: &[u8]) -> bool {
    let marker = b"{\"placeholder\"";
    if root.len() < marker.len() {
        return false;
    }
    let mut index = 0;
    while index < marker.len() {
        if root[index] != marker[index] {
            return false;
        }
        index += 1;
    }
    true
}

const _: () = assert!(
    FIXTURE_ROOT || !(placeholder(source::ROOT) || source::METADATA.is_empty() || source::TARGETS.is_empty()),
    "release/tuf/root.json is the placeholder and the release repository has no URLs, so a release build would trust no root; build a test or drill app with --features fixture-root"
);

const CHANNEL: &str = "stable";
const PACKAGE_DEADLINE: Duration = Duration::from_secs(900);

fn transport() -> HttpTransport {
    HttpTransportBuilder::new().connect_timeout(STALL).timeout(PACKAGE_DEADLINE).build()
}

fn repository() -> Option<Repository> {
    Some(Repository {
        metadata: Url::parse(source::METADATA).ok()?,
        targets: Url::parse(source::TARGETS).ok()?,
    })
}

pub struct Releases {
    store: Store,
    repository: Option<Repository>,
    installed: Version,
}

impl Releases {
    pub fn new(directory: PathBuf, installed: Version) -> Releases {
        Releases {
            store: Store::new(directory),
            repository: repository(),
            installed,
        }
    }

    fn request(&self, version: &str, file: &str) -> Option<Request> {
        let (system, rest) = TARGET.split_once('-')?;
        let (arch, kind) = rest.split_once('-')?;
        Some(Request {
            channel: CHANNEL.into(),
            system: system.into(),
            arch: arch.into(),
            kind: kind.into(),
            version: Version::parse(version).ok()?,
            file: file.into(),
            installed: self.installed.clone(),
        })
    }
}

impl Trust for Releases {
    async fn key(&self) -> Authorized {
        let Some(repository) = self.repository.as_ref() else {
            return Authorized::Unverified;
        };
        match ownmcp_trust::key(&self.store, source::ROOT, transport(), repository).await {
            Ok(key) => Authorized::Key(key),
            Err(error) if error.withdraws_key() => Authorized::Withdrawn,
            Err(_) => Authorized::Unverified,
        }
    }

    async fn select(&self, version: &str, file: &str, key: &UpdaterKey) -> Result<StagedTarget, Refusal> {
        let repository = self.repository.as_ref().ok_or(Refusal::Unreachable)?;
        let request = self.request(version, file).ok_or(Refusal::Refused)?;
        ownmcp_trust::select(&self.store, source::ROOT, transport(), repository, &request, key)
            .await
            .map_err(|error| match error {
                ownmcp_trust::Error::Tough(inner) if matches!(*inner, tough::error::Error::Transport { .. }) => Refusal::Unreachable,
                _ => Refusal::Refused,
            })
    }
}
