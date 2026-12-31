mod keys;
mod record;
mod store;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use semver::Version;
use serde_json::Value;
use std::fmt;
use std::path::{Path, PathBuf};
use tough::schema::{RoleType, Root, Signed};
use tough::{ExpirationEnforcement, IntoVec, Prefix, RepositoryLoader, TargetName, Transport};
use url::Url;

pub use store::{Lock, Store, write_atomic};

const UPDATER_KEY: &str = "updater/minisign.pub";

#[derive(Debug, Clone)]
pub struct Request {
    pub channel: String,
    pub system: String,
    pub arch: String,
    pub kind: String,
    pub version: Version,
    pub file: String,
    pub installed: Version,
}

impl Request {
    pub fn target_name(&self) -> String {
        format!(
            "releases/{}/{}/{}/{}/{}/{}",
            self.channel, self.system, self.arch, self.kind, self.version, self.file
        )
    }

    fn binding(&self, key_id: &str) -> [(&'static str, String); 6] {
        [
            ("channel", self.channel.clone()),
            ("system", self.system.clone()),
            ("arch", self.arch.clone()),
            ("kind", self.kind.clone()),
            ("version", self.version.to_string()),
            ("keyId", key_id.to_owned()),
        ]
    }
}

#[derive(Debug, Clone)]
pub struct Repository {
    pub metadata: Url,
    pub targets: Url,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdaterKey {
    pub key_id: String,
    pub pubkey: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedTarget {
    pub name: String,
    pub path: PathBuf,
    pub length: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Download<'a> {
    Always,
    Unless(&'a str),
    Never,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selected {
    pub sha256: String,
    pub staged: Option<StagedTarget>,
}

#[derive(Debug, Clone, Copy)]
pub struct Wanted<'a> {
    pub name: &'a str,
    pub most: u64,
    pub known: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Document {
    Unchanged,
    New { bytes: Vec<u8>, sha256: String },
}

#[derive(Debug)]
pub enum Error {
    Busy,
    Store(std::io::Error),
    Corrupt(serde_json::Error),
    Unreadable(serde_json::Error),
    Tough(Box<tough::error::Error>),
    DuplicateKey {
        role: String,
    },
    KeyForm {
        keyid: String,
    },
    NoUpdaterKey,
    KeyBinding {
        expected: String,
        actual: Option<String>,
    },
    KeyChanged {
        expected: String,
        actual: String,
    },
    MalformedKey(&'static str),
    NoTarget(String),
    Binding {
        field: &'static str,
        expected: String,
        actual: Option<String>,
    },
    NotNewer {
        version: Version,
        installed: Version,
    },
    Length {
        expected: u64,
        actual: u64,
    },
    TooLarge {
        name: String,
        most: u64,
        length: u64,
    },
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Busy => write!(f, "another process holds the desktop trust store"),
            Self::Store(error) => write!(f, "the desktop trust store cannot be used: {error}"),
            Self::Corrupt(error) => write!(f, "the desktop trust state is not valid JSON: {error}"),
            Self::Unreadable(error) => write!(f, "the release metadata does not verify: its state cannot be read back: {error}"),
            Self::Tough(error) => write!(f, "the release metadata does not verify: {error}"),
            Self::DuplicateKey { role } => write!(f, "the {role} role lists one public key under two key IDs"),
            Self::KeyForm { keyid } => write!(f, "the public key {keyid} is no plain Ed25519 or P-256 key"),
            Self::NoUpdaterKey => write!(f, "the top-level targets role authorizes no {UPDATER_KEY}"),
            Self::KeyBinding { expected, actual } => write!(f, "the target {UPDATER_KEY} binds keyId to {actual:?}, and its key has {expected}"),
            Self::KeyChanged { expected, actual } => write!(
                f,
                "the top-level targets role authorizes the updater key {actual}, and the update check uses {expected}"
            ),
            Self::MalformedKey(reason) => write!(f, "the authorized updater key is malformed: {reason}"),
            Self::NoTarget(name) => write!(f, "the release metadata lists no target {name}"),
            Self::Binding { field, expected, actual } => write!(f, "the target binds {field} to {actual:?}, and the request needs {expected}"),
            Self::NotNewer { version, installed } => write!(f, "the target version {version} is not newer than the installed {installed}"),
            Self::Length { expected, actual } => write!(f, "the staged target has {actual} bytes, and its descriptor names {expected}"),
            Self::TooLarge { name, most, length } => write!(f, "the target {name} has {length} bytes, and at most {most} are allowed"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Store(error) => Some(error),
            Self::Corrupt(error) | Self::Unreadable(error) => Some(error),
            Self::Tough(error) => Some(&**error),
            _ => None,
        }
    }
}

impl Error {
    pub fn withdraws_key(&self) -> bool {
        matches!(self, Self::NoUpdaterKey | Self::MalformedKey(_) | Self::KeyBinding { .. })
    }
}

impl From<tough::error::Error> for Error {
    fn from(error: tough::error::Error) -> Self {
        Self::Tough(Box::new(error))
    }
}

pub async fn key(store: &Store, shipped_root: &[u8], transport: impl Transport + 'static, repository: &Repository) -> Result<UpdaterKey, Error> {
    let _lock = store.lock()?;
    verified(store, shipped_root, transport, repository).await?.key
}

pub async fn select(
    store: &Store,
    shipped_root: &[u8],
    transport: impl Transport + 'static,
    repository: &Repository,
    request: &Request,
    key: &UpdaterKey,
    download: Download<'_>,
) -> Result<Selected, Error> {
    let _lock = store.lock()?;
    let verified = verified(store, shipped_root, transport, repository).await?;
    let authorized = verified.key?;
    if authorized != *key {
        return Err(Error::KeyChanged {
            expected: key.key_id.clone(),
            actual: authorized.key_id,
        });
    }
    let selected = release(store, &verified.loaded, request, key, download).await;
    if let Err(error) = commit(store, &verified.loaded, &verified.scratch) {
        if let Ok(Selected { staged: Some(staged), .. }) = &selected {
            let _ = std::fs::remove_file(&staged.path);
        }
        return Err(error);
    }
    selected
}

pub async fn document(
    store: &Store,
    shipped_root: &[u8],
    transport: impl Transport + 'static,
    repository: &Repository,
    wanted: Wanted<'_>,
) -> Result<Document, Error> {
    let _lock = store.lock()?;
    let (loaded, scratch) = cycle(store, shipped_root, transport, repository).await?;
    commit(store, &loaded, &scratch)?;
    contents(&loaded, wanted).await
}

async fn contents(loaded: &tough::Repository, Wanted { name, most, known }: Wanted<'_>) -> Result<Document, Error> {
    let target = TargetName::new(name)?;
    let absent = || Error::NoTarget(name.to_owned());
    let descriptor = loaded.targets().signed.targets.get(&target).ok_or_else(absent)?;
    let sha256 = hex(&descriptor.hashes.sha256);
    if known == Some(sha256.as_str()) {
        return Ok(Document::Unchanged);
    }
    let length = descriptor.length;
    if length > most {
        return Err(Error::TooLarge {
            name: name.to_owned(),
            most,
            length,
        });
    }
    let bytes = loaded.read_target(&target).await?.ok_or_else(absent)?.into_vec().await?;
    let actual = bytes.len() as u64;
    if actual != length {
        return Err(Error::Length { expected: length, actual });
    }
    Ok(Document::New { bytes, sha256 })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

struct Verified {
    loaded: tough::Repository,
    scratch: PathBuf,
    key: Result<UpdaterKey, Error>,
}

fn commit(store: &Store, loaded: &tough::Repository, scratch: &Path) -> Result<(), Error> {
    store.commit(serde_json::to_value(loaded.root()).map_err(Error::Corrupt)?, scratch)
}

async fn verified(store: &Store, shipped_root: &[u8], transport: impl Transport + 'static, repository: &Repository) -> Result<Verified, Error> {
    let (loaded, scratch) = cycle(store, shipped_root, transport, repository).await?;
    let key = updater_key(&loaded).await;
    commit(store, &loaded, &scratch)?;
    Ok(Verified { loaded, scratch, key })
}

async fn cycle(
    store: &Store,
    shipped_root: &[u8],
    transport: impl Transport + 'static,
    repository: &Repository,
) -> Result<(tough::Repository, PathBuf), Error> {
    let committed = store.committed()?;
    let trusted = match &committed {
        Some(state) => serde_json::to_vec(&state.root).map_err(Error::Corrupt)?,
        None => shipped_root.to_vec(),
    };
    keys::distinct_root(&trusted)?;
    let scratch = store.scratch(committed.as_ref())?;
    let recorder = record::Recorder::new(transport);
    let loaded = match RepositoryLoader::new(&trusted, repository.metadata.clone(), repository.targets.clone())
        .transport(recorder.clone())
        .datastore(&scratch)
        .expiration_enforcement(ExpirationEnforcement::Safe)
        .load()
        .await
    {
        Ok(loaded) => loaded,
        Err(error) => {
            keep_verified_root(store, committed.as_ref(), &trusted, &scratch, &recorder)?;
            return Err(error.into());
        }
    };
    for root in recorder.roots() {
        keys::distinct_root(&root)?;
    }
    keys::distinct_delegations(&loaded.targets().signed)?;
    Ok((loaded, scratch))
}

fn parse_root(bytes: &[u8]) -> Result<Signed<Root>, Error> {
    serde_json::from_slice(bytes).map_err(Error::Corrupt)
}

fn keep_verified_root(store: &Store, committed: Option<&store::State>, trusted: &[u8], scratch: &Path, recorder: &record::Recorder) -> Result<(), Error> {
    let Some(bytes) = store::read_optional(&scratch.join("root.json"))? else {
        return Ok(());
    };
    let verified = parse_root(&bytes)?;
    let previous = parse_root(trusted)?;
    if verified.signed.version <= previous.signed.version {
        return Ok(());
    }
    let persisted = serde_json::to_value(&verified).map_err(Error::Corrupt)?;
    for root in recorder.roots() {
        keys::distinct_root(&root)?;
        if parse_root(&root).ok().and_then(|fetched| serde_json::to_value(fetched).ok()).as_ref() == Some(&persisted) {
            let rotated = [RoleType::Timestamp, RoleType::Snapshot]
                .into_iter()
                .any(|role| previous.signed.keys(role).ne(verified.signed.keys(role)));
            return store.commit_root(persisted, committed, rotated);
        }
    }
    Ok(())
}

async fn updater_key(loaded: &tough::Repository) -> Result<UpdaterKey, Error> {
    let name = TargetName::new(UPDATER_KEY)?;
    let descriptor = loaded.targets().signed.targets.get(&name).ok_or(Error::NoUpdaterKey)?;
    let stream = loaded.read_target(&name).await?.ok_or(Error::NoUpdaterKey)?;
    let bytes = stream.into_vec().await?;
    let text = String::from_utf8(bytes).map_err(|_| Error::MalformedKey("the key file is not UTF-8"))?;
    let key_id = keys::minisign_key_id(&text)?;
    let recorded = descriptor.custom.get("keyId").and_then(Value::as_str);
    if recorded != Some(key_id.as_str()) {
        return Err(Error::KeyBinding {
            expected: key_id,
            actual: recorded.map(str::to_owned),
        });
    }
    Ok(UpdaterKey {
        key_id,
        pubkey: STANDARD.encode(text),
    })
}

async fn release(store: &Store, loaded: &tough::Repository, request: &Request, key: &UpdaterKey, download: Download<'_>) -> Result<Selected, Error> {
    let name = request.target_name();
    let target_name = TargetName::new(name.as_str())?;
    let descriptor = loaded
        .targets()
        .signed
        .find_target(&target_name, false)
        .map_err(|_| Error::NoTarget(name.clone()))?;
    for (field, expected) in request.binding(&key.key_id) {
        let actual = descriptor.custom.get(field).and_then(Value::as_str);
        if actual != Some(expected.as_str()) {
            return Err(Error::Binding {
                field,
                expected,
                actual: actual.map(str::to_owned),
            });
        }
    }
    if request.version <= request.installed {
        return Err(Error::NotNewer {
            version: request.version.clone(),
            installed: request.installed.clone(),
        });
    }
    let sha256 = hex(&descriptor.hashes.sha256);
    if download == Download::Never || download == Download::Unless(&sha256) {
        return Ok(Selected { sha256, staged: None });
    }
    let staging = store.staging()?;
    loaded.save_target(&target_name, &staging, Prefix::None).await?;
    let path = name.split('/').fold(staging, |path, segment| path.join(segment));
    let length = std::fs::metadata(&path).map_err(Error::Store)?.len();
    if length != descriptor.length {
        std::fs::remove_file(&path).map_err(Error::Store)?;
        return Err(Error::Length {
            expected: descriptor.length,
            actual: length,
        });
    }
    let staged = StagedTarget {
        name,
        path,
        length,
        sha256: sha256.clone(),
    };
    Ok(Selected { sha256, staged: Some(staged) })
}
