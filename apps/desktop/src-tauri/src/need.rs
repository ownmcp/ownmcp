use ownmcp_control::generated::AccountInNeed;
use std::sync::{Mutex, MutexGuard, PoisonError};

pub const ACCOUNTS: &str = "ownmcp://accounts";

#[derive(Default)]
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub struct Change {
    pub told: Vec<AccountInNeed>,
    pub fine: Vec<String>,
    #[cfg(target_os = "linux")]
    pub done: Option<std::sync::mpsc::Sender<()>>,
}

#[derive(Default)]
pub struct Held(Mutex<Option<Vec<AccountInNeed>>>);

impl Held {
    fn list(&self) -> MutexGuard<'_, Option<Vec<AccountInNeed>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn replace(&self, accounts: Vec<AccountInNeed>, in_front: bool) -> Change {
        let Some(before) = self.list().replace(accounts.clone()) else {
            return Change::default();
        };
        let lacks = |list: &[AccountInNeed], account: &str| list.iter().all(|need| need.account != account);
        let fine = before
            .iter()
            .filter(|known| lacks(&accounts, &known.account))
            .map(|known| known.account.clone())
            .collect();
        let told = accounts.into_iter().filter(|now| !in_front && lacks(&before, &now.account)).collect();
        Change {
            told,
            fine,
            #[cfg(target_os = "linux")]
            done: None,
        }
    }

    pub fn menu_text(&self) -> Option<String> {
        match self.list().as_deref() {
            None | Some([]) => None,
            Some([one]) => Some(one.title.replace('&', "&&")),
            Some(several) => Some(format!("{} accounts need a sign-in", several.len())),
        }
    }
}

pub const fn is_in_front(visible: bool, minimized: bool, focused: bool) -> bool {
    visible && !minimized && focused
}

#[cfg(not(target_os = "macos"))]
pub fn report(sent: Result<(), impl std::fmt::Display>) {
    if let Err(error) = sent {
        eprintln!("NoticeFailed: {error}");
    }
}

#[cfg(any(test, not(target_os = "macos")))]
pub fn escaped(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::{AccountInNeed, Held, escaped, is_in_front};

    fn needing(account: &str, title: &str) -> AccountInNeed {
        AccountInNeed {
            account: account.to_owned(),
            link: format!("ownmcp://accounts/{account}"),
            title: title.to_owned(),
            text: "Sign in again.".to_owned(),
        }
    }

    fn told(held: &Held, accounts: &[&str], in_front: bool) -> Vec<String> {
        let accounts = accounts.iter().map(|account| needing(account, "You are signed out of LinkedIn")).collect();
        held.replace(accounts, in_front).told.into_iter().map(|need| need.account).collect()
    }

    #[test]
    fn each_account_that_comes_into_need_behind_other_windows_is_told_once() {
        let held = Held::default();
        let steps = [&[][..], &["a"], &["a"], &["a", "b", "c"], &["c", "b", "a"], &["b"]].map(|accounts| told(&held, accounts, false));
        assert_eq!(steps, [vec![], vec!["a"], vec![], vec!["b", "c"], vec![], vec![]]);
    }

    #[test]
    fn an_account_that_was_fine_in_between_is_told_again() {
        let held = Held::default();
        let steps = [&[][..], &["a"], &[], &["a"]].map(|accounts| told(&held, accounts, false));
        assert_eq!(steps, [vec![], vec!["a"], vec![], vec!["a"]]);
    }

    #[test]
    fn an_account_that_needs_the_person_when_the_app_starts_is_not_told() {
        let held = Held::default();
        assert_eq!([told(&held, &["a"], false), told(&held, &["a"], false)], [Vec::<String>::new(), vec![]]);
        assert_eq!(held.menu_text().as_deref(), Some("You are signed out of LinkedIn"));
    }

    #[test]
    fn an_account_that_comes_into_need_in_front_of_the_person_stays_untold_after_the_window_closes() {
        let held = Held::default();
        let steps = [told(&held, &[], true), told(&held, &["a"], true), told(&held, &["a"], false)];
        assert_eq!(steps, [Vec::<String>::new(), vec![], vec![]]);
    }

    #[test]
    fn a_need_that_changes_its_words_is_not_told_again() {
        let held = Held::default();
        told(&held, &[], false);
        told(&held, &["a"], false);
        let change = held.replace(vec![needing("a", "LinkedIn wants to confirm that it is you")], false);
        assert!(change.told.is_empty() && change.fine.is_empty(), "other words count as another need");
        assert_eq!(held.menu_text().as_deref(), Some("LinkedIn wants to confirm that it is you"));
    }

    #[test]
    fn an_account_that_leaves_the_list_is_fine_once() {
        let held = Held::default();
        let steps = [&["a", "b"][..], &["b"], &["b"], &[]].map(|accounts| {
            let accounts = accounts.iter().map(|account| needing(account, "You are signed out of LinkedIn")).collect();
            held.replace(accounts, false).fine
        });
        assert_eq!(steps, [vec![], vec!["a"], vec![], vec!["b"]]);
    }

    #[test]
    fn an_ampersand_in_a_title_marks_no_key_in_the_menu() {
        let held = Held::default();
        held.replace(vec![needing("a", "You are signed out of R&D")], false);
        assert_eq!(held.menu_text().as_deref(), Some("You are signed out of R&&D"));
    }

    #[test]
    fn a_title_stays_text_inside_markup() {
        assert_eq!(escaped(r#"R&D <b>"new"</b>"#), "R&amp;D &lt;b&gt;&quot;new&quot;&lt;/b&gt;");
    }

    #[test]
    fn only_a_visible_window_with_the_focus_is_in_front() {
        let cases = [
            (true, false, true),
            (true, false, false),
            (true, true, true),
            (false, false, true),
            (false, false, false),
        ];
        assert_eq!(
            cases.map(|(visible, minimized, focused)| is_in_front(visible, minimized, focused)),
            [true, false, false, false, false]
        );
    }

    #[test]
    fn the_words_for_the_tray_name_one_account_and_count_several() {
        let held = Held::default();
        let mut words = vec![held.menu_text()];
        for accounts in [&["a"][..], &["a", "b"], &[]] {
            told(&held, accounts, false);
            words.push(held.menu_text());
        }
        assert_eq!(
            words,
            [
                None,
                Some("You are signed out of LinkedIn".to_owned()),
                Some("2 accounts need a sign-in".to_owned()),
                None
            ]
        );
    }
}
