use crate::folder::system;
use serde::Deserialize;
use std::path::Path;
use std::time::{Duration, Instant};

const WITHIN: Duration = Duration::from_secs(10);

const NEWEST_VERSION: &str = "https://ownmcp.dev";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Place {
    NewestVersion,
    FreshStartGuide,
}

fn address(place: Place, resources: Option<&Path>) -> Option<String> {
    match place {
        Place::NewestVersion => Some(NEWEST_VERSION.to_owned()),
        Place::FreshStartGuide => {
            let file = resources?.join("guides").join("start-fresh.txt");
            let shipped = std::fs::symlink_metadata(&file).is_ok_and(|found| found.is_file());
            shipped.then(|| file.to_str().map(str::to_owned)).flatten()
        }
    }
}

fn opened(place: Place, resources: Option<&Path>, start: impl FnOnce(&str) -> bool) -> bool {
    address(place, resources).as_deref().is_some_and(start)
}

pub fn open(place: Place, resources: Option<&Path>) -> bool {
    opened(place, resources, |address| system::start(address, Instant::now() + WITHIN))
}

#[cfg(test)]
mod tests {
    use super::{Place, opened};
    use std::cell::RefCell;

    fn named(name: &str) -> Option<Place> {
        serde_json::from_value(name.into()).ok()
    }

    #[test]
    fn a_name_that_is_not_listed_is_refused() {
        let listed = [named("newestVersion"), named("freshStartGuide")];
        assert_eq!(listed, [Some(Place::NewestVersion), Some(Place::FreshStartGuide)]);
        for name in ["", "NewestVersion", "https://ownmcp.dev", "file:///etc/passwd", "../start-fresh.txt"] {
            assert_eq!(named(name), None, "{name}");
        }
    }

    #[test]
    fn a_place_is_started_once_and_its_answer_comes_back() {
        for opens in [true, false] {
            let started = RefCell::new(Vec::new());
            let answer = opened(Place::NewestVersion, None, |address| {
                started.borrow_mut().push(address.to_owned());
                opens
            });
            assert_eq!(started.into_inner(), ["https://ownmcp.dev"]);
            assert_eq!(answer, opens);
        }
    }

    #[test]
    fn only_the_shipped_guide_is_started() {
        let root = tempfile::tempdir().expect("a folder");
        let file = root.path().join("guides").join("start-fresh.txt");
        let asked = |resources| {
            let mut started = None;
            let answer = opened(Place::FreshStartGuide, resources, |address| {
                started = Some(address.to_owned());
                true
            });
            assert_eq!(answer, started.is_some());
            started
        };
        assert_eq!(asked(Some(root.path())), None);
        std::fs::create_dir_all(&file).expect("a folder in its place");
        assert_eq!(asked(Some(root.path())), None);
        std::fs::remove_dir(&file).expect("the folder is gone");
        std::fs::write(&file, "guide").expect("the guide");
        assert_eq!(asked(Some(root.path())).as_deref(), file.to_str());
        assert_eq!(asked(None), None);
    }
}
