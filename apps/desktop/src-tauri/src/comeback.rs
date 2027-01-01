use crate::update::{Cause, durable};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::time::Duration;

const FILE: &str = "comeback.json";
const VALID_FOR: Duration = Duration::from_mins(10);

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Comeback {
    pub from: String,
    pub at: u64,
    pub hidden: bool,
    pub settings: bool,
    pub links: Vec<String>,
}

impl Comeback {
    pub fn after(cause: Cause, is_open: bool, from: String, links: Vec<String>, at: u64) -> Comeback {
        let is_person = cause == Cause::Person;
        Comeback {
            from,
            at,
            hidden: !is_person && !is_open,
            settings: is_person,
            links,
        }
    }

    pub fn leave(&self, dir: &Path) -> std::io::Result<()> {
        durable(&dir.join(FILE), &serde_json::to_vec(self)?)
    }

    fn left(dir: &Path, now: u64) -> Option<Comeback> {
        serde_json::from_slice::<Comeback>(&fs::read(dir.join(FILE)).ok()?)
            .ok()
            .filter(|comeback| u128::from(now.abs_diff(comeback.at)) < VALID_FOR.as_millis())
    }

    pub fn is_under_way(dir: &Path, now: u64, installed: &str) -> bool {
        Comeback::left(dir, now).is_some_and(|comeback| comeback.from == installed)
    }

    pub fn take(dir: &Path, now: u64) -> Option<Comeback> {
        let comeback = Comeback::left(dir, now);
        fs::remove_file(dir.join(FILE)).ok()?;
        comeback
    }

    pub fn forget(dir: &Path) {
        let _ = fs::remove_file(dir.join(FILE));
    }
}

#[cfg(test)]
mod tests {
    use super::Comeback;
    use crate::update::Cause;

    #[test]
    fn a_click_leads_back_to_the_settings_and_an_idle_restart_stays_hidden_unless_the_window_opened() {
        let seen = [(Cause::Person, true), (Cause::Idle, false), (Cause::Idle, true)].map(|(cause, is_open)| {
            let comeback = Comeback::after(cause, is_open, "0.1.0".to_owned(), vec!["ownmcp://settings".to_owned()], 1);
            (comeback.from, comeback.hidden, comeback.settings, comeback.links.len())
        });
        assert_eq!(
            seen,
            [(false, true), (true, false), (false, false)].map(|(hidden, settings)| ("0.1.0".to_owned(), hidden, settings, 1))
        );
    }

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

    #[test]
    fn an_install_is_under_way_for_the_version_that_started_it_until_ten_minutes_pass() {
        let dir = tempfile::tempdir().unwrap();
        let before = Comeback::is_under_way(dir.path(), 1_000_000, "0.1.0");
        Comeback {
            from: "0.1.0".to_owned(),
            at: 1_000_000,
            ..Comeback::default()
        }
        .leave(dir.path())
        .unwrap();
        let seen = [("0.1.0", 599_999), ("0.1.1", 599_999), ("0.1.0", 600_000)]
            .map(|(installed, after)| Comeback::is_under_way(dir.path(), 1_000_000 + after, installed));
        let taken = Comeback::take(dir.path(), 1_000_000).is_some();
        assert_eq!((before, seen, taken), (false, [true, false, false], true));
    }
}
