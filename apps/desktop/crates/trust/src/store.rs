use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use crate::Error;

const STATE: &str = "trust.json";
const LOCK_PATIENCE: Duration = Duration::from_secs(1);
const LOCK_PAUSE: Duration = Duration::from_millis(10);
const DATASTORE_FILES: [(&str, Field); 3] = [
    ("timestamp.json", Field::Timestamp),
    ("snapshot.json", Field::Snapshot),
    ("latest_known_time.json", Field::Time),
];

#[derive(Clone, Copy)]
enum Field {
    Timestamp,
    Snapshot,
    Time,
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct State {
    pub(crate) root: Value,
    timestamp: Option<Value>,
    snapshot: Option<Value>,
    time: Option<Value>,
}

impl State {
    fn field(&mut self, field: Field) -> &mut Option<Value> {
        match field {
            Field::Timestamp => &mut self.timestamp,
            Field::Snapshot => &mut self.snapshot,
            Field::Time => &mut self.time,
        }
    }
}

#[derive(Debug)]
pub struct Store {
    directory: PathBuf,
}

#[derive(Debug)]
pub struct Lock {
    _file: File,
}

impl Store {
    pub fn new(directory: impl Into<PathBuf>) -> Self {
        Self { directory: directory.into() }
    }

    pub fn lock(&self) -> Result<Lock, Error> {
        fs::create_dir_all(&self.directory).map_err(Error::Store)?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.directory.join("lock"))
            .map_err(Error::Store)?;
        let started = Instant::now();
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Lock { _file: file }),
                Err(TryLockError::WouldBlock) if started.elapsed() < LOCK_PATIENCE => thread::sleep(LOCK_PAUSE),
                Err(TryLockError::WouldBlock) => return Err(Error::Busy),
                Err(TryLockError::Error(error)) => return Err(Error::Store(error)),
            }
        }
    }

    pub fn root_version(&self) -> Result<Option<u64>, Error> {
        Ok(self
            .committed()?
            .and_then(|state| state.root.pointer("/signed/version").and_then(Value::as_u64)))
    }

    pub(crate) fn committed(&self) -> Result<Option<State>, Error> {
        read_optional(&self.directory.join(STATE))?
            .map(|bytes| serde_json::from_slice(&bytes).map_err(Error::Corrupt))
            .transpose()
    }

    pub(crate) fn scratch(&self, committed: Option<&State>) -> Result<PathBuf, Error> {
        let scratch = self.directory.join("scratch");
        if scratch.exists() {
            fs::remove_dir_all(&scratch).map_err(Error::Store)?;
        }
        fs::create_dir_all(&scratch).map_err(Error::Store)?;
        if let Some(state) = committed {
            for (file, field) in DATASTORE_FILES {
                let value = match field {
                    Field::Timestamp => &state.timestamp,
                    Field::Snapshot => &state.snapshot,
                    Field::Time => &state.time,
                };
                if let Some(value) = value {
                    fs::write(scratch.join(file), serde_json::to_vec(value).map_err(Error::Corrupt)?).map_err(Error::Store)?;
                }
            }
        }
        Ok(scratch)
    }

    pub(crate) fn commit(&self, root: Value, scratch: &Path) -> Result<(), Error> {
        let mut state = State {
            root,
            timestamp: None,
            snapshot: None,
            time: None,
        };
        for (file, field) in DATASTORE_FILES {
            *state.field(field) = read_optional(&scratch.join(file))?
                .map(|bytes| serde_json::from_slice(&bytes).map_err(Error::Corrupt))
                .transpose()?;
        }
        self.write(&state)
    }

    pub(crate) fn commit_root(&self, root: Value, committed: Option<&State>, rotated: bool) -> Result<(), Error> {
        let kept = |value: Option<&Value>| value.filter(|_| !rotated).cloned();
        let state = State {
            root,
            timestamp: kept(committed.and_then(|state| state.timestamp.as_ref())),
            snapshot: kept(committed.and_then(|state| state.snapshot.as_ref())),
            time: committed.and_then(|state| state.time.clone()),
        };
        self.write(&state)
    }

    fn write(&self, state: &State) -> Result<(), Error> {
        let bytes = serde_json::to_vec(state).map_err(Error::Corrupt)?;
        serde_json::from_slice::<State>(&bytes).map_err(Error::Unreadable)?;
        write_atomic(&self.directory.join(STATE), &bytes).map_err(Error::Store)
    }

    pub(crate) fn staging(&self) -> Result<PathBuf, Error> {
        let staging = self.directory.join("staged");
        if staging.exists() {
            fs::remove_dir_all(&staging).map_err(Error::Store)?;
        }
        fs::create_dir_all(&staging).map_err(Error::Store)?;
        Ok(staging)
    }
}

pub(crate) fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, Error> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(Error::Store(error)),
    }
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let directory = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "the path has no parent directory"))?;
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".tmp");
    let temporary = directory.join(name);
    let mut file = File::create(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    publish(&temporary, path, directory)
}

#[cfg(unix)]
fn publish(temporary: &Path, path: &Path, directory: &Path) -> io::Result<()> {
    fs::rename(temporary, path)?;
    File::open(directory)?.sync_all()
}

#[cfg(windows)]
fn publish(temporary: &Path, path: &Path, _directory: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW};
    let wide = |path: &Path| path.as_os_str().encode_wide().chain([0]).collect::<Vec<u16>>();
    let (from, to) = (wide(temporary), wide(path));
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
