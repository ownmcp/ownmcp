use crate::update::{Authorized, Refusal, STALL, TARGET, Trust, is_full};
use ownmcp_trust::{Download, Repository, Request, Selected, Store, UpdaterKey};
use semver::Version;
use std::error::Error;
use std::io;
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

    async fn select(&self, version: &str, file: &str, key: &UpdaterKey, download: Download<'_>) -> Result<Selected, Refusal> {
        let repository = self.repository.as_ref().ok_or(Refusal::Unreachable)?;
        let request = self.request(version, file).ok_or(Refusal::Refused)?;
        ownmcp_trust::select(&self.store, source::ROOT, transport(), repository, &request, key, download)
            .await
            .map_err(|error| refusal(&error))
    }
}

fn refusal(error: &ownmcp_trust::Error) -> Refusal {
    let causes = || {
        let first: &(dyn Error + 'static) = error;
        std::iter::successors(Some(first), |cause| (*cause).source())
    };
    let files = || causes().filter_map(|cause| cause.downcast_ref::<io::Error>());
    let lists = || causes().filter_map(|cause| cause.downcast_ref::<tough::error::Error>());
    if files().any(is_full) {
        Refusal::Full
    } else if lists().any(|error| matches!(error, tough::error::Error::HashMismatch { .. } | tough::error::Error::MaxSizeExceeded { .. })) {
        Refusal::Refused
    } else if matches!(error, ownmcp_trust::Error::Busy)
        || files().next().is_some()
        || lists().any(|error| matches!(error, tough::error::Error::Transport { .. }))
    {
        Refusal::Unreachable
    } else if matches!(error, ownmcp_trust::Error::NoTarget(_)) {
        Refusal::Unlisted
    } else {
        Refusal::Refused
    }
}

#[cfg(test)]
mod tests {
    use super::{Refusal, refusal};
    use ownmcp_trust::{Download, Error, Repository, Request, Store, key, select};
    use semver::Version;
    use std::io;
    use std::path::Path;
    use tough::{Bytes, FilesystemTransport, Transport, TransportError, TransportErrorKind, TransportStream, async_trait};
    use url::Url;

    #[derive(Clone, Copy, Debug)]
    enum Package {
        Changed,
        Cut,
    }

    #[async_trait]
    impl Transport for Package {
        async fn fetch(&self, url: Url) -> Result<TransportStream, TransportError> {
            if !url.path().contains("/releases/") {
                return FilesystemTransport.fetch(url).await;
            }
            let answer = match self {
                Package::Changed => Ok(Bytes::from_static(b"synthetic OwnMCP 0.2.0 amd64 PACKAGE\n")),
                Package::Cut => Err(TransportError::new(TransportErrorKind::Other, url.as_str())),
            };
            Ok(Box::pin(futures_util::stream::iter([answer])))
        }
    }

    fn refused(package: Package) -> Refusal {
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../release/tuf/fixtures")
            .canonicalize()
            .unwrap();
        let shipped = std::fs::read(fixtures.join("root.json")).unwrap();
        let folder = |name: &str| Url::from_directory_path(fixtures.join("current").join(name)).unwrap();
        let repository = Repository {
            metadata: folder("metadata"),
            targets: folder("targets"),
        };
        let request = Request {
            channel: "stable".into(),
            system: "linux".into(),
            arch: "x86_64".into(),
            kind: "deb".into(),
            version: Version::new(0, 2, 0),
            file: "OwnMCP_0.2.0_amd64.deb".into(),
            installed: Version::new(0, 1, 0),
        };
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path());
        tauri::async_runtime::block_on(async {
            let key = key(&store, &shipped, FilesystemTransport, &repository).await.unwrap();
            let error = select(&store, &shipped, package, &repository, &request, &key, Download::Always)
                .await
                .unwrap_err();
            refusal(&error)
        })
    }

    #[test]
    fn a_changed_package_a_cut_download_a_full_disk_and_a_missing_entry_are_told_apart() {
        let full = refusal(&Error::Store(io::ErrorKind::StorageFull.into()));
        let denied = refusal(&Error::Store(io::ErrorKind::PermissionDenied.into()));
        let unlisted = refusal(&Error::NoTarget("releases/stable/0.2.0".into()));
        assert_eq!(
            [refused(Package::Changed), refused(Package::Cut), full, denied, unlisted],
            [Refusal::Refused, Refusal::Unreachable, Refusal::Full, Refusal::Unreachable, Refusal::Unlisted]
        );
    }
}
