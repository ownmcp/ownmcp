use crate::update::durable;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::time::Duration;

const FILE: &str = "comeback.json";
const VALID_FOR: Duration = Duration::from_mins(10);

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Comeback {
    pub at: u64,
    pub hidden: bool,
    pub settings: bool,
    pub links: Vec<String>,
}

impl Comeback {
    pub fn leave(&self, dir: &Path) -> std::io::Result<()> {
        durable(&dir.join(FILE), &serde_json::to_vec(self)?)
    }

    pub fn take(dir: &Path, now: u64) -> Option<Comeback> {
        let path = dir.join(FILE);
        let bytes = fs::read(&path).ok()?;
        fs::remove_file(&path).ok()?;
        serde_json::from_slice::<Comeback>(&bytes)
            .ok()
            .filter(|comeback| u128::from(now.abs_diff(comeback.at)) < VALID_FOR.as_millis())
    }

    pub fn forget(dir: &Path) {
        let _ = fs::remove_file(dir.join(FILE));
    }
}

#[cfg(test)]
mod tests {
    use super::Comeback;

    #[test]
    fn the_way_back_is_read_once_and_only_within_ten_minutes() {
        let dir = tempfile::tempdir().unwrap();
        let comeback = Comeback {
            at: 1_000_000,
            settings: true,
            links: vec!["ownmcp://settings".to_owned()],
            ..Comeback::default()
        };
        let taken = [1_000_000 + 599_999, 1_000_000 + 600_000, 0].map(|now| {
            comeback.leave(dir.path()).unwrap();
            (Comeback::take(dir.path(), now), Comeback::take(dir.path(), now))
        });
        assert_eq!(taken, [(Some(comeback), None), (None, None), (None, None)]);
    }
}
