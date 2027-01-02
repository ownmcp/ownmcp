use crate::update::durable;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

pub struct Automatic {
    file: PathBuf,
    on: Mutex<bool>,
}

impl Automatic {
    pub fn open(dir: &Path) -> Automatic {
        let file = dir.join("automatic.json");
        let on = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(false),
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        };
        Automatic { file, on: Mutex::new(on) }
    }

    pub fn is_on(&self) -> bool {
        *self.on.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn set(&self, on: bool) -> std::io::Result<()> {
        let mut held = self.on.lock().unwrap_or_else(PoisonError::into_inner);
        durable(&self.file, if on { b"true" } else { b"false" })?;
        *held = on;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::Automatic;

    #[test]
    fn it_is_on_until_a_person_turns_it_off_also_after_a_restart_and_a_refused_change_leaves_it() {
        let dir = tempfile::tempdir().unwrap();
        let first = Automatic::open(dir.path());
        let fresh = first.is_on();
        first.set(false).unwrap();
        let kept = (first.is_on(), Automatic::open(dir.path()).is_on());
        std::fs::write(dir.path().join("file"), "").unwrap();
        let blocked = Automatic::open(&dir.path().join("file"));
        let before = blocked.is_on();
        let refused = (blocked.set(!before).is_err(), blocked.is_on() == before);
        assert_eq!((fresh, kept, refused), (true, (false, false), (true, true)));
    }

    #[test]
    fn a_choice_that_cannot_be_read_counts_as_off_until_a_person_chooses_again() {
        let seen = ["", "tru", "{}"].map(|text| {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join("automatic.json"), text).unwrap();
            let damaged = Automatic::open(dir.path());
            let before = damaged.is_on();
            damaged.set(true).unwrap();
            (before, Automatic::open(dir.path()).is_on())
        });
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("automatic.json")).unwrap();
        assert_eq!((seen, Automatic::open(dir.path()).is_on()), ([(false, true); 3], false));
    }
}
