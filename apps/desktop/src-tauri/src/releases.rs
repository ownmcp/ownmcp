use crate::update::{Refusal, STALL, TARGET, Trust};
use ownmcp_trust::{Repository, Request, StagedTarget, Store, UpdaterKey};
use semver::Version;
use std::path::PathBuf;
use std::time::Duration;
use tough::{HttpTransport, HttpTransportBuilder};
use url::Url;

pub const ROOT: &[u8] = include_bytes!("../../../../release/tuf/fixtures/root.json");
const METADATA: Option<&str> = option_env!("OWNMCP_RELEASE_METADATA");
const TARGETS: Option<&str> = option_env!("OWNMCP_RELEASE_TARGETS");
const CHANNEL: &str = "stable";
const PACKAGE_DEADLINE: Duration = Duration::from_secs(900);

fn transport() -> HttpTransport {
    HttpTransportBuilder::new().connect_timeout(STALL).timeout(PACKAGE_DEADLINE).build()
}

fn repository() -> Option<Repository> {
    Some(Repository {
        metadata: Url::parse(METADATA?).ok()?,
        targets: Url::parse(TARGETS?).ok()?,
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
    async fn key(&self) -> Option<UpdaterKey> {
        ownmcp_trust::key(&self.store, ROOT, transport(), self.repository.as_ref()?).await.ok()
    }

    async fn select(&self, version: &str, file: &str, key: &UpdaterKey) -> Result<StagedTarget, Refusal> {
        let repository = self.repository.as_ref().ok_or(Refusal::Unreachable)?;
        let request = self.request(version, file).ok_or(Refusal::Refused)?;
        ownmcp_trust::select(&self.store, ROOT, transport(), repository, &request, key)
            .await
            .map_err(|error| match error {
                ownmcp_trust::Error::Tough(inner) if matches!(*inner, tough::error::Error::Transport { .. }) => Refusal::Unreachable,
                _ => Refusal::Refused,
            })
    }
}

