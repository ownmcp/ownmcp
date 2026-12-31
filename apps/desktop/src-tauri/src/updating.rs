use crate::need::{Change, Notice};
use crate::update::{Applied, Apply, Cause, Checked, Phase, Stop, Trust, Updates, Waiting, durable};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tauri::ipc::Channel;

const SETTINGS: &str = "ownmcp://settings";
const BETWEEN_LOOKS: Duration = Duration::from_mins(1);
const HOUR: u64 = 3_600_000;
const DAY: u64 = 24 * HOUR;
const AFTER_CUTS: [u64; 3] = [HOUR, 4 * HOUR, DAY];
const TOLD_AFTER: u64 = 3 * DAY;
const OVERDUE_AFTER: u64 = 7 * DAY;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum At {
    Download,
    Integrity,
    Space,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Row {
    None,
    Downloading { version: String },
    Ready { version: String, unreached: bool },
    ByHand { version: String },
    Failed { version: String, at: At },
    NotInstalled { version: String },
    Installing { version: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overdue {
    pub checked_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Seen {
    pub installed: String,
    pub overdue: Option<Overdue>,
    pub update: Row,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Diary {
    since: u64,
    answered: Option<u64>,
    ready: Option<(String, u64)>,
    told: Option<String>,
}

struct Keeper {
    installed: String,
    diary: Diary,
    row: Row,
    next: u64,
    cuts: usize,
    unreached: Option<u64>,
}

fn resting(waiting: Option<Waiting>) -> Row {
    match waiting {
        None => Row::None,
        Some(Waiting { version, failed: true }) => Row::NotInstalled { version },
        Some(Waiting { version, failed: false }) => Row::Ready { version, unreached: false },
    }
}

impl Keeper {
    fn new(installed: String, diary: Option<Diary>, waiting: Option<Waiting>, unattended: bool, now: u64) -> Keeper {
        let row = match resting(waiting) {
            Row::Ready { version, .. } | Row::NotInstalled { version } if !unattended => Row::ByHand { version },
            row => row,
        };
        Keeper {
            installed,
            diary: diary.unwrap_or(Diary {
                since: now,
                ..Diary::default()
            }),
            row,
            next: now,
            cuts: 0,
            unreached: None,
        }
    }

    fn is_due(&self, now: u64) -> bool {
        self.next.checked_sub(now).is_none_or(|left| left == 0 || left > DAY)
    }

    fn checked(&mut self, now: u64, checked: Checked, waiting: Option<Waiting>) {
        self.next = now + DAY;
        if checked == Checked::Unanswered {
            self.next = now + HOUR;
            if matches!(self.row, Row::Downloading { .. }) {
                self.row = resting(waiting);
            }
            return;
        }
        self.diary.answered = Some(now);
        self.row = match checked {
            Checked::Unanswered | Checked::Current => Row::None,
            Checked::Ready { .. } => resting(waiting),
            Checked::ByHand { version } => Row::ByHand { version },
            Checked::Failed { version, phase } => {
                let at = match phase {
                    Phase::Download => At::Download,
                    Phase::Integrity => At::Integrity,
                    Phase::Space => At::Space,
                };
                if at == At::Download {
                    self.next = now + AFTER_CUTS[self.cuts.min(AFTER_CUTS.len() - 1)];
                    self.cuts += 1;
                }
                Row::Failed { version, at }
            }
        };
        if !matches!(self.row, Row::Failed { .. }) {
            self.cuts = 0;
        }
        match &self.row {
            Row::Ready { version, .. } | Row::NotInstalled { version } if self.diary.ready.as_ref().is_none_or(|(ready, _)| ready != version) => {
                self.diary.ready = Some((version.clone(), now));
            }
            _ => {}
        }
    }

    fn applied(&mut self, version: String, applied: Applied) -> bool {
        self.row = match applied {
            Applied::HandedOff | Applied::Busy => return false,
            Applied::Deferred => Row::Ready { version, unreached: true },
            Applied::Unavailable => Row::ByHand { version },
            Applied::StopRefused | Applied::ApplyFailed => Row::NotInstalled { version },
            Applied::NoCandidate | Applied::Damaged | Applied::Withdrawn | Applied::Changed | Applied::Untrusted => Row::None,
        };
        self.row == Row::None
    }

    fn version(&self) -> Option<String> {
        match &self.row {
            Row::Ready { version, .. } | Row::NotInstalled { version } => Some(version.clone()),
            _ => None,
        }
    }

    fn may_reach(&self, now: u64) -> bool {
        self.unreached.is_none_or(|at| now.abs_diff(at) >= HOUR)
    }

    fn notice(&mut self, now: u64) -> Option<Notice> {
        let installed = &self.installed;
        let waited = |version: &str| {
            self.diary
                .ready
                .as_ref()
                .is_some_and(|(ready, at)| ready == version && now.saturating_sub(*at) >= TOLD_AFTER)
        };
        let (version, title, text) = match &self.row {
            Row::ByHand { version } => (
                version,
                format!("OwnMCP {version} is out"),
                "Get it at ownmcp.dev and install it over this version.".to_owned(),
            ),
            Row::Ready { version, .. } if waited(version) => (
                version,
                format!("OwnMCP {version} is ready"),
                "Restart OwnMCP in Settings to install it.".to_owned(),
            ),
            Row::NotInstalled { version } if waited(version) => (
                version,
                format!("OwnMCP {version} did not install"),
                format!("This {} keeps OwnMCP {installed}.", if cfg!(target_os = "macos") { "Mac" } else { "device" }),
            ),
            _ => return None,
        };
        if self.diary.told.as_ref() == Some(version) {
            return None;
        }
        self.diary.told = Some(version.clone());
        Some(Notice {
            id: "update".to_owned(),
            link: SETTINGS.to_owned(),
            title,
            text,
        })
    }

    fn seen(&self, now: u64, wanted: bool) -> Seen {
        let checked_at = self.diary.answered;
        let update = match &self.row {
            Row::Ready { version, .. } | Row::NotInstalled { version } if wanted => Row::Installing { version: version.clone() },
            row => row.clone(),
        };
        Seen {
            installed: self.installed.clone(),
            overdue: (now.saturating_sub(checked_at.unwrap_or(self.diary.since)) >= OVERDUE_AFTER).then_some(Overdue { checked_at }),
            update,
        }
    }
}

struct Watched {
    keeper: Keeper,
    written: Option<Diary>,
    seen: Seen,
    given: u32,
    listeners: HashMap<u32, Channel<Seen>>,
}

pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;
pub type Tell = Box<dyn Fn(Change) + Send + Sync>;

pub struct Updating<S, A, T> {
    updates: Updates<S, A, T>,
    clock: Clock,
    tell: Tell,
    diary: PathBuf,
    turn: tokio::sync::Mutex<()>,
    wanted: AtomicBool,
    watched: Mutex<Watched>,
}

impl<S: Stop, A: Apply, T: Trust> Updating<S, A, T> {
    pub fn new(updates: Updates<S, A, T>, diary: PathBuf, clock: Clock, tell: Tell) -> Updating<S, A, T> {
        let now = clock();
        let written: Option<Diary> = std::fs::read(&diary).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        let keeper = Keeper::new(updates.installed().to_string(), written.clone(), updates.waiting(), updates.unattended(), now);
        let seen = keeper.seen(now, false);
        let updating = Updating {
            updates,
            clock,
            tell,
            diary,
            turn: tokio::sync::Mutex::new(()),
            wanted: AtomicBool::new(false),
            watched: Mutex::new(Watched {
                keeper,
                written,
                seen,
                given: 0,
                listeners: HashMap::new(),
            }),
        };
        updating.change(|_, _| ());
        updating
    }

    fn watched(&self) -> MutexGuard<'_, Watched> {
        self.watched.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn change<R>(&self, change: impl FnOnce(&mut Keeper, u64) -> R) -> R {
        let now = (self.clock)();
        let mut watched = self.watched();
        let answer = change(&mut watched.keeper, now);
        let notice = watched.keeper.notice(now);
        if watched.written.as_ref() != Some(&watched.keeper.diary) {
            let diary = watched.keeper.diary.clone();
            if let Err(error) = serde_json::to_vec(&diary).map_err(Into::into).and_then(|bytes| durable(&self.diary, &bytes)) {
                eprintln!("UpdateDiaryFailed: {error}");
            }
            watched.written = Some(diary);
        }
        let seen = watched.keeper.seen(now, self.wanted.load(Ordering::SeqCst));
        if seen != watched.seen {
            watched.seen = seen;
            for listener in watched.listeners.values() {
                let _ = listener.send(watched.seen.clone());
            }
        }
        drop(watched);
        if let Some(notice) = notice {
            (self.tell)(Change::single(notice));
        }
        answer
    }

    pub fn subscribe(&self, listener: Channel<Seen>) -> u32 {
        let mut watched = self.watched();
        watched.given += 1;
        let id = watched.given;
        let _ = listener.send(watched.seen.clone());
        watched.listeners.insert(id, listener);
        id
    }

    pub fn close(&self, id: u32) {
        self.watched().listeners.remove(&id);
    }

    pub fn release(&self) {
        self.watched().listeners.clear();
    }

    async fn check(&self) {
        let checked = self
            .updates
            .check(|version| {
                self.change(|keeper, _| keeper.row = Row::Downloading { version: version.to_owned() });
            })
            .await;
        let waiting = self.updates.waiting();
        self.change(|keeper, now| keeper.checked(now, checked, waiting));
    }

    pub async fn look(&self) {
        let _turn = self.turn.lock().await;
        if self.change(|keeper, now| keeper.is_due(now)) {
            self.check().await;
        }
    }

    pub async fn keep_looking(&self) {
        loop {
            tokio::time::sleep(BETWEEN_LOOKS).await;
            self.look().await;
            self.install_when_idle().await;
        }
    }

    fn answer(&self) {
        let watched = self.watched();
        for listener in watched.listeners.values() {
            let _ = listener.send(watched.seen.clone());
        }
    }

    pub async fn install(&self) {
        if !self.wanted.swap(true, Ordering::SeqCst) {
            self.attempt().await;
            self.answer();
        }
    }

    async fn attempt(&self) {
        self.change(|_, _| ());
        let _turn = self.turn.lock().await;
        let version = self.change(|keeper, _| keeper.version());
        let Some(version) = version else {
            self.wanted.store(false, Ordering::SeqCst);
            return;
        };
        let applied = self.updates.apply(Cause::Person).await;
        self.wanted.store(applied == Applied::HandedOff, Ordering::SeqCst);
        if self.change(|keeper, _| keeper.applied(version, applied)) {
            self.check().await;
        }
    }

    pub async fn install_when_idle(&self) {
        let _turn = self.turn.lock().await;
        let version = self.change(|keeper, now| keeper.version().filter(|_| keeper.may_reach(now)));
        let Some(version) = version.filter(|_| self.updates.may_restart() && self.updates.starts_by_itself()) else {
            return;
        };
        let applied = self.updates.apply(Cause::Idle).await;
        eprintln!("update while idle {applied:?}");
        self.change(|keeper, now| match applied {
            Applied::Deferred => keeper.unreached = Some(now),
            Applied::NoCandidate => keeper.row = Row::Failed { version, at: At::Download },
            Applied::Damaged => keeper.row = Row::Failed { version, at: At::Integrity },
            _ => _ = keeper.applied(version, applied),
        });
    }

    pub async fn retry(&self) {
        let failed = self.change(|keeper, _| matches!(keeper.row, Row::Failed { .. }));
        if !failed {
            return self.install().await;
        }
        if let Ok(_turn) = self.turn.try_lock() {
            self.check().await;
        }
        self.answer();
    }
}

#[cfg(test)]
mod tests {
    use super::{DAY, Diary, HOUR, Keeper, Row, Updating};
    use crate::comeback::Comeback;
    use crate::update::tests::{Engine, Mirror, Native, OFFER, Reply, Rig, attempted, gated, rig};
    use crate::update::{Applied, Checked, Host, Phase, Waiting};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::ipc::{Channel, InvokeResponseBody};

    const NOW: u64 = 1_000 * DAY;

    type Lines = Arc<Mutex<Vec<String>>>;

    fn taken(lines: &Lines) -> Vec<String> {
        std::mem::take(&mut *lines.lock().unwrap())
    }

    struct App {
        rig: Rig,
        updating: Arc<Updating<Engine, Native, Mirror>>,
        rows: Lines,
        notices: Lines,
    }

    async fn app(host: Host, engine: Engine, native: Native) -> App {
        let mut rig = rig(host, engine, native).await;
        let other = self::rig(Host::Deb, Engine::default(), Native::default()).await;
        let updates = Arc::try_unwrap(std::mem::replace(&mut rig.updates, other.updates)).ok().unwrap();
        let (hours, notices, rows) = (rig.hours.clone(), Lines::default(), Lines::default());
        let told = notices.clone();
        let updating = Updating::new(
            updates,
            rig.dir.join("diary.json"),
            Arc::new(move || hours.load(Ordering::SeqCst) * HOUR),
            Box::new(move |change| {
                told.lock()
                    .unwrap()
                    .extend(change.told.into_iter().map(|notice| format!("{} {}", notice.title, notice.link)))
            }),
        );
        let seen = rows.clone();
        updating.subscribe(Channel::new(move |body| {
            if let InvokeResponseBody::Json(json) = body {
                let state: serde_json::Value = serde_json::from_str(&json).unwrap();
                seen.lock().unwrap().push(state["update"].to_string());
            }
            Ok(())
        }));
        App {
            rig,
            updating: Arc::new(updating),
            rows,
            notices,
        }
    }

    #[test]
    fn the_row_follows_a_version_from_the_download_to_an_install_that_failed() {
        tauri::async_runtime::block_on(async {
            let failing = Native {
                fail: true,
                ..Native::default()
            };
            let app = app(Host::Nsis, Engine::default(), failing).await;
            app.updating.look().await;
            app.updating.install().await;
            assert_eq!(
                taken(&app.rows),
                [
                    r#"{"kind":"none"}"#,
                    r#"{"kind":"downloading","version":"0.1.1"}"#,
                    r#"{"kind":"ready","unreached":false,"version":"0.1.1"}"#,
                    r#"{"kind":"installing","version":"0.1.1"}"#,
                    r#"{"kind":"notInstalled","version":"0.1.1"}"#,
                    r#"{"kind":"notInstalled","version":"0.1.1"}"#,
                ]
            );
        });
    }

    #[test]
    fn a_setup_that_was_refused_leaves_a_button_at_the_next_start_and_a_click_hands_over_again() {
        tauri::async_runtime::block_on(async {
            for (under_way, waits) in [
                (true, r#"{"kind":"ready","unreached":false,"version":"0.1.1"}"#),
                (false, r#"{"kind":"notInstalled","version":"0.1.1"}"#),
            ] {
                let App { rig, updating, rows, .. } = app(Host::Nsis, Engine::default(), Native::default()).await;
                updating.look().await;
                updating.install().await;
                if under_way {
                    let comeback = Comeback {
                        from: "0.1.0".into(),
                        at: rig.hours.load(Ordering::SeqCst) * HOUR,
                        ..Comeback::default()
                    };
                    comeback.leave(&rig.dir).unwrap();
                }
                let Updating {
                    updates, clock, tell, diary, ..
                } = Arc::try_unwrap(updating).ok().unwrap();
                let restarted = Updating::new(updates, diary, clock, tell);
                taken(&rows);
                let seen = rows.clone();
                restarted.subscribe(Channel::new(move |body| {
                    if let InvokeResponseBody::Json(json) = body {
                        let state: serde_json::Value = serde_json::from_str(&json).unwrap();
                        seen.lock().unwrap().push(state["update"].to_string());
                    }
                    Ok(())
                }));
                restarted.retry().await;
                let attempts: HashMap<String, Vec<serde_json::Value>> = serde_json::from_slice(&std::fs::read(rig.dir.join("attempts.json")).unwrap()).unwrap();
                let stages: Vec<_> = attempts.values().flatten().map(|attempt| attempt["stage"].as_str().unwrap()).collect();
                assert_eq!((taken(&rows).first().map(String::as_str), stages), (Some(waits), vec!["handed_off"; 2]));
            }
        });
    }

    #[test]
    fn a_click_without_internet_says_so_until_a_check_passes() {
        tauri::async_runtime::block_on(async {
            let app = app(Host::Nsis, Engine::default(), Native::default()).await;
            app.updating.look().await;
            app.rig.feed.set(Reply::Unavailable);
            taken(&app.rows);
            app.updating.install().await;
            app.rig.hours.fetch_add(24, Ordering::SeqCst);
            app.updating.look().await;
            let offline = taken(&app.rows);
            app.rig.feed.set(OFFER);
            app.rig.hours.fetch_add(1, Ordering::SeqCst);
            app.updating.look().await;
            assert_eq!(
                (offline, taken(&app.rows)),
                (
                    vec![
                        r#"{"kind":"installing","version":"0.1.1"}"#.to_owned(),
                        r#"{"kind":"ready","unreached":true,"version":"0.1.1"}"#.to_owned(),
                        r#"{"kind":"ready","unreached":true,"version":"0.1.1"}"#.to_owned()
                    ],
                    vec![r#"{"kind":"ready","unreached":false,"version":"0.1.1"}"#.to_owned()]
                )
            );
        });
    }

    #[test]
    fn a_ready_version_installs_only_while_idle_and_asks_again_after_an_hour_without_internet() {
        tauri::async_runtime::block_on(async {
            let idle = Arc::new(AtomicBool::new(false));
            let engine = Engine::idling(idle.clone());
            let failing = Native {
                fail: true,
                ..Native::default()
            };
            let app = app(Host::Nsis, engine, failing).await;
            app.updating.look().await;
            taken(&app.rows);
            app.updating.install_when_idle().await;
            idle.store(true, Ordering::SeqCst);
            app.rig.feed.set(Reply::Unavailable);
            app.updating.install_when_idle().await;
            app.rig.feed.set(OFFER);
            app.updating.install_when_idle().await;
            let unreached = taken(&app.rows);
            app.rig.hours.fetch_add(1, Ordering::SeqCst);
            app.updating.install_when_idle().await;
            assert_eq!(
                (unreached, taken(&app.rows)),
                (Vec::new(), vec![r#"{"kind":"notInstalled","version":"0.1.1"}"#.to_owned()])
            );
        });
    }

    #[test]
    fn a_busy_engine_puts_no_restart_off() {
        tauri::async_runtime::block_on(async {
            let idle = Arc::new(AtomicBool::new(false));
            let failing = Native {
                fail: true,
                ..Native::default()
            };
            let app = app(Host::Nsis, Engine::idling(idle.clone()), failing).await;
            app.updating.look().await;
            taken(&app.rows);
            app.rig.feed.set(Reply::Unavailable);
            app.updating.install_when_idle().await;
            app.rig.feed.set(OFFER);
            idle.store(true, Ordering::SeqCst);
            app.updating.install_when_idle().await;
            assert_eq!(taken(&app.rows), [r#"{"kind":"notInstalled","version":"0.1.1"}"#]);
        });
    }

    #[test]
    fn a_package_that_disappears_each_time_is_downloaded_once_a_day() {
        tauri::async_runtime::block_on(async {
            let idle = Arc::new(AtomicBool::new(true));
            let app = app(Host::Nsis, Engine::idling(idle), Native::default()).await;
            let mut downloads = Vec::new();
            for hours in [0, 0, 0, 23, 1, 0] {
                app.rig.hours.fetch_add(hours, Ordering::SeqCst);
                app.updating.look().await;
                downloads.push(taken(&app.rows).iter().filter(|row| row.contains("downloading")).count());
                let _ = std::fs::remove_file(app.rig.dir.join("candidate.bin"));
                app.updating.install_when_idle().await;
            }
            assert_eq!(downloads, [1, 0, 0, 0, 1, 0]);
        });
    }

    #[test]
    fn a_package_that_is_gone_or_damaged_while_idle_is_named_and_a_click_downloads_it_again() {
        tauri::async_runtime::block_on(async {
            let mut seen = Vec::new();
            for damaged in [false, true] {
                let idle = Arc::new(AtomicBool::new(true));
                let app = app(Host::Nsis, Engine::idling(idle), Native::default()).await;
                app.updating.look().await;
                let package = app.rig.dir.join("candidate.bin");
                if damaged {
                    std::fs::write(&package, "other").unwrap();
                } else {
                    std::fs::remove_file(&package).unwrap();
                }
                taken(&app.rows);
                app.updating.install_when_idle().await;
                app.updating.retry().await;
                let mut rows = taken(&app.rows);
                rows.dedup();
                seen.push(rows);
            }
            assert_eq!(
                seen,
                ["download", "integrity"].map(|at| vec![
                    format!(r#"{{"at":"{at}","kind":"failed","version":"0.1.1"}}"#),
                    r#"{"kind":"downloading","version":"0.1.1"}"#.to_owned(),
                    r#"{"kind":"ready","unreached":false,"version":"0.1.1"}"#.to_owned(),
                ])
            );
        });
    }

    #[test]
    fn a_click_on_a_package_that_is_gone_downloads_it_again_for_the_next_click() {
        tauri::async_runtime::block_on(async {
            let app = app(Host::Nsis, Engine::default(), Native::default()).await;
            app.updating.look().await;
            std::fs::remove_file(app.rig.dir.join("candidate.bin")).unwrap();
            app.updating.install().await;
            let ready = taken(&app.rows).last().cloned();
            app.updating.install().await;
            assert_eq!(
                (ready.as_deref(), taken(&app.rows).last().map(String::as_str)),
                (
                    Some(r#"{"kind":"ready","unreached":false,"version":"0.1.1"}"#),
                    Some(r#"{"kind":"installing","version":"0.1.1"}"#)
                )
            );
        });
    }

    #[test]
    fn an_install_that_fails_while_idle_gets_a_second_attempt_a_day_later_and_no_third() {
        tauri::async_runtime::block_on(async {
            let failing = Native {
                fail: true,
                ..Native::default()
            };
            let app = app(Host::Nsis, Engine::idling(Arc::new(AtomicBool::new(true))), failing).await;
            app.updating.look().await;
            let mut attempts = Vec::new();
            for hours in [0, 23, 1, 24, 24] {
                app.rig.hours.fetch_add(hours, Ordering::SeqCst);
                app.updating.install_when_idle().await;
                attempts.push(attempted(&app.rig.dir));
            }
            assert_eq!(attempts, [1, 1, 2, 2, 2]);
        });
    }

    #[test]
    fn a_version_the_signed_list_does_not_name_yet_is_asked_for_again_after_an_hour() {
        tauri::async_runtime::block_on(async {
            let app = app(Host::Nsis, Engine::default(), Native::default()).await;
            app.rig.listed.store(false, Ordering::SeqCst);
            app.updating.look().await;
            let early = taken(&app.rows);
            app.rig.listed.store(true, Ordering::SeqCst);
            app.rig.hours.fetch_add(1, Ordering::SeqCst);
            app.updating.look().await;
            let [none, downloading, ready] = [
                r#"{"kind":"none"}"#,
                r#"{"kind":"downloading","version":"0.1.1"}"#,
                r#"{"kind":"ready","unreached":false,"version":"0.1.1"}"#,
            ];
            assert_eq!(
                (early, taken(&app.rows)),
                (
                    vec![none.to_owned(), downloading.to_owned(), none.to_owned()],
                    vec![downloading.to_owned(), ready.to_owned()]
                )
            );
        });
    }

    #[test]
    fn a_stopped_version_leaves_the_row_and_a_second_click_starts_nothing() {
        tauri::async_runtime::block_on(async {
            let (engine, waited, release) = gated();
            let app = app(Host::Nsis, engine, Native::default()).await;
            app.updating.look().await;
            app.rig.feed.set(Reply::NoContent);
            app.updating.install().await;
            assert_eq!(taken(&app.rows).last().map(String::as_str), Some(r#"{"kind":"none"}"#));
            app.rig.feed.set(OFFER);
            app.rig.hours.fetch_add(24, Ordering::SeqCst);
            app.updating.look().await;
            let first = app.updating.clone();
            let first = std::thread::spawn(move || tauri::async_runtime::block_on(first.install()));
            waited.recv_timeout(Duration::from_secs(10)).unwrap();
            tokio::time::timeout(Duration::from_secs(5), app.updating.install())
                .await
                .expect("a second click ends at once");
            release.send(()).unwrap();
            first.join().unwrap();
            assert_eq!(taken(&app.rows).last().map(String::as_str), Some(r#"{"kind":"installing","version":"0.1.1"}"#));
        });
    }

    #[test]
    fn a_version_to_install_by_hand_is_told_once_across_restarts() {
        tauri::async_runtime::block_on(async {
            let app = app(Host::Deb, Engine::default(), Native::default()).await;
            app.updating.look().await;
            app.rig.hours.fetch_add(24, Ordering::SeqCst);
            app.updating.look().await;
            assert_eq!(taken(&app.notices), ["OwnMCP 0.1.1 is out ownmcp://settings"]);
            let diary: Diary = serde_json::from_slice(&std::fs::read(app.rig.dir.join("diary.json")).unwrap()).unwrap();
            let mut again = Keeper::new("0.1.0".into(), Some(diary), None, false, NOW);
            again.checked(NOW, Checked::ByHand { version: "0.1.1".into() }, None);
            assert!(again.notice(NOW).is_none());
            again.checked(NOW, Checked::ByHand { version: "0.1.2".into() }, None);
            assert_eq!(again.notice(NOW).map(|notice| notice.title), Some("OwnMCP 0.1.2 is out".to_owned()));
        });
    }

    #[test]
    fn a_retry_without_internet_answers_with_the_same_row() {
        tauri::async_runtime::block_on(async {
            let app = app(Host::Nsis, Engine::default(), Native::default()).await;
            app.rig.feed.set(Reply::Offer {
                version: "0.1.1",
                signature: "",
                path: "/missing",
            });
            app.updating.look().await;
            app.rig.feed.set(Reply::Unavailable);
            taken(&app.rows);
            app.updating.retry().await;
            assert_eq!(taken(&app.rows), [r#"{"at":"download","kind":"failed","version":"0.1.1"}"#]);
        });
    }

    fn keeper() -> Keeper {
        Keeper::new("0.1.0".into(), None, None, true, NOW)
    }

    fn waiting(version: &str, failed: bool) -> Option<Waiting> {
        Some(Waiting {
            version: version.into(),
            failed,
        })
    }

    fn next(keeper: &Keeper, from: u64) -> u64 {
        (0..=200)
            .find(|quarter| keeper.is_due(from + quarter * HOUR / 4))
            .map_or(u64::MAX, |quarter| quarter / 4)
    }

    #[test]
    fn the_next_look_depends_on_what_the_last_one_found() {
        let failed = |phase| Checked::Failed {
            version: "0.1.1".into(),
            phase,
        };
        let mut keeper = keeper();
        assert_eq!(next(&keeper, NOW), 0);
        let steps = [
            Checked::Current,
            Checked::Unanswered,
            failed(Phase::Download),
            failed(Phase::Download),
            failed(Phase::Download),
            failed(Phase::Download),
            Checked::Current,
            failed(Phase::Download),
            failed(Phase::Integrity),
            failed(Phase::Space),
        ];
        let hours = steps.map(|checked| {
            keeper.checked(NOW, checked, None);
            next(&keeper, NOW)
        });
        assert_eq!(hours, [24, 1, 1, 4, 24, 24, 24, 1, 24, 24]);
    }

    #[test]
    fn a_clock_that_was_set_back_holds_no_look_back() {
        let mut keeper = keeper();
        keeper.checked(NOW, Checked::Current, None);
        assert_eq!((keeper.is_due(NOW - HOUR), keeper.is_due(NOW - 30 * DAY)), (true, true));
    }

    #[test]
    fn a_version_that_waits_three_days_is_told_once_also_after_a_restart_and_a_failed_install() {
        let mut first = keeper();
        first.checked(NOW, Checked::Ready { version: "0.1.1".into() }, waiting("0.1.1", false));
        let early = first.notice(NOW + 3 * DAY - 1);
        let mut second = Keeper::new("0.1.0".into(), Some(first.diary.clone()), waiting("0.1.1", true), true, NOW + 2 * DAY);
        second.checked(NOW + 2 * DAY, Checked::Ready { version: "0.1.1".into() }, waiting("0.1.1", true));
        let told = [3, 3, 30].map(|days| second.notice(NOW + days * DAY).map(|notice| notice.title));
        second.checked(NOW + 31 * DAY, Checked::Ready { version: "0.1.2".into() }, waiting("0.1.2", false));
        let newer = [33, 34, 35].map(|days| second.notice(NOW + days * DAY).map(|notice| notice.title));
        assert!(early.is_none());
        assert_eq!(told, [Some("OwnMCP 0.1.1 did not install".to_owned()), None, None]);
        assert_eq!(newer, [None, Some("OwnMCP 0.1.2 is ready".to_owned()), None]);
    }

    #[test]
    fn a_week_without_an_answer_is_named_with_the_last_answer() {
        let mut keeper = keeper();
        let overdue = |keeper: &Keeper, now| serde_json::to_string(&keeper.seen(now, false).overdue).unwrap();
        let never = [7 * DAY - 1, 7 * DAY].map(|after| overdue(&keeper, NOW + after));
        keeper.checked(NOW + 8 * DAY, Checked::Current, None);
        keeper.checked(NOW + 9 * DAY, Checked::Unanswered, None);
        let once = [15 * DAY - 1, 15 * DAY].map(|after| overdue(&keeper, NOW + after));
        let last = format!(r#"{{"checkedAt":{}}}"#, NOW + 8 * DAY);
        assert_eq!(
            (never, once),
            (["null".to_owned(), r#"{"checkedAt":null}"#.to_owned()], ["null".to_owned(), last])
        );
    }

    #[test]
    fn an_attempt_that_changed_nothing_names_its_reason() {
        let mut keeper = keeper();
        let rows = [
            Applied::Deferred,
            Applied::Unavailable,
            Applied::StopRefused,
            Applied::ApplyFailed,
            Applied::Withdrawn,
        ]
        .map(|applied| {
            let again = keeper.applied("0.1.1".into(), applied);
            (keeper.row.clone(), again)
        });
        let version = || "0.1.1".to_owned();
        assert_eq!(
            rows,
            [
                (
                    Row::Ready {
                        version: version(),
                        unreached: true
                    },
                    false
                ),
                (Row::ByHand { version: version() }, false),
                (Row::NotInstalled { version: version() }, false),
                (Row::NotInstalled { version: version() }, false),
                (Row::None, true)
            ]
        );
    }
}
