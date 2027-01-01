use ownmcp_control::generated::{AccountInNeed, AssistantArrivedParams};
use std::sync::{Mutex, MutexGuard, PoisonError};

pub const ACCOUNTS: &str = "ownmcp://accounts";

pub struct Notice {
    pub id: String,
    pub link: String,
    pub title: String,
    pub text: String,
}

impl From<AccountInNeed> for Notice {
    fn from(
        AccountInNeed {
            account, link, title, text, ..
        }: AccountInNeed,
    ) -> Notice {
        Notice {
            id: account,
            link,
            title,
            text,
        }
    }
}

impl From<AssistantArrivedParams> for Notice {
    fn from(AssistantArrivedParams { assistant, link, title, text }: AssistantArrivedParams) -> Notice {
        Notice {
            id: assistant,
            link,
            title,
            text,
        }
    }
}

#[derive(Default)]
pub struct Change {
    pub told: Vec<Notice>,
    pub fine: Vec<String>,
    pub moved: bool,
    #[cfg(target_os = "macos")]
    pub asks: bool,
    #[cfg(target_os = "linux")]
    pub done: Option<std::sync::mpsc::Sender<()>>,
}

impl Change {
    pub fn single(notice: Notice) -> Change {
        Change {
            told: vec![notice],
            #[cfg(target_os = "macos")]
            asks: true,
            ..Change::default()
        }
    }

    pub fn arrival(assistant: AssistantArrivedParams) -> Change {
        Change::single(assistant.into())
    }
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
        let states = |list: &[AccountInNeed]| list.iter().map(|need| (need.account.clone(), need.title.clone())).collect::<Vec<_>>();
        let moved = states(&before) != states(&accounts);
        let fine = before
            .iter()
            .filter(|known| lacks(&accounts, &known.account))
            .map(|known| known.account.clone())
            .collect();
        let told = accounts
            .into_iter()
            .filter(|now| !in_front && lacks(&before, &now.account))
            .map(Notice::from)
            .collect();
        Change {
            told,
            fine,
            moved,
            #[cfg(target_os = "macos")]
            asks: false,
            #[cfg(target_os = "linux")]
            done: None,
        }
    }

    pub fn menu_text(&self) -> Option<String> {
        match self.list().as_deref() {
            None | Some([]) => None,
            Some([one]) => Some(format!("{} ({})", one.title, one.name).replace('&', "&&")),
            Some(several) => Some(format!("{} accounts need a sign-in", several.len())),
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq)]
enum Asking {
    #[default]
    Unneeded,
    Due,
    Asked,
}

#[derive(Default)]
pub struct Question(Mutex<Asking>);

impl Question {
    fn asks(&self, next: impl FnOnce(Asking) -> Asking) -> bool {
        let mut asking = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let before = *asking;
        *asking = next(before);
        before != Asking::Asked && *asking == Asking::Asked
    }

    pub fn hear(&self, connected: bool, in_front: bool) -> bool {
        self.asks(|before| match before {
            Asking::Asked => Asking::Asked,
            _ if !connected => Asking::Unneeded,
            _ if in_front => Asking::Asked,
            _ => Asking::Due,
        })
    }

    pub fn comes_to_front(&self) -> bool {
        self.asks(|before| if before == Asking::Due { Asking::Asked } else { before })
    }
}

#[cfg(any(target_os = "macos", test))]
pub fn link_or_accounts(link: Option<String>) -> String {
    link.filter(|link| link.starts_with(crate::links::SCHEME))
        .unwrap_or_else(|| ACCOUNTS.to_owned())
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
    use super::{ACCOUNTS, AccountInNeed, Held, Question, escaped, is_in_front, link_or_accounts};

    fn needing(account: &str, title: &str) -> AccountInNeed {
        AccountInNeed {
            account: account.to_owned(),
            link: format!("ownmcp://accounts/{account}"),
            name: format!("R&D {account}"),
            title: title.to_owned(),
            text: "Sign in again.".to_owned(),
        }
    }

    fn told(held: &Held, accounts: &[&str], in_front: bool) -> Vec<String> {
        let accounts = accounts.iter().map(|account| needing(account, "You are signed out of LinkedIn")).collect();
        held.replace(accounts, in_front).told.into_iter().map(|notice| notice.id).collect()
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
        assert_eq!(held.menu_text().as_deref(), Some("You are signed out of LinkedIn (R&&D a)"));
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
        assert_eq!(held.menu_text().as_deref(), Some("LinkedIn wants to confirm that it is you (R&&D a)"));
    }

    #[test]
    fn the_window_reads_again_after_each_change_of_the_list_and_after_no_repeated_one() {
        let held = Held::default();
        let steps = [
            vec![],
            vec![],
            vec![needing("a", "You are signed out of LinkedIn")],
            vec![needing("a", "You are signed out of LinkedIn")],
            vec![needing("a", "LinkedIn wants to confirm that it is you")],
            vec![],
            vec![],
        ];
        assert_eq!(
            steps.map(|accounts| held.replace(accounts, true).moved),
            [false, false, true, false, true, true, false]
        );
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
    fn an_ampersand_in_a_title_or_a_name_marks_no_key_in_the_menu() {
        let held = Held::default();
        held.replace(vec![needing("a", "You are signed out of R&D")], false);
        assert_eq!(held.menu_text().as_deref(), Some("You are signed out of R&&D (R&&D a)"));
    }

    #[test]
    fn a_name_stays_text_inside_markup() {
        assert_eq!(escaped(r#"R&D <b>"new"</b>"#), "R&amp;D &lt;b&gt;&quot;new&quot;&lt;/b&gt;");
    }

    #[test]
    fn the_question_comes_at_once_in_front_of_the_person() {
        let question = Question::default();
        assert_eq!(
            [question.hear(true, true), question.comes_to_front(), question.hear(true, true)],
            [true, false, false]
        );
    }

    #[test]
    fn the_question_waits_for_the_window_and_comes_once() {
        let question = Question::default();
        assert_eq!(
            [question.hear(true, false), question.comes_to_front(), question.comes_to_front()],
            [false, true, false]
        );
        assert_eq!([question.hear(true, false), question.comes_to_front()], [false; 2]);
    }

    #[test]
    fn no_question_comes_before_an_account_is_connected() {
        let question = Question::default();
        assert_eq!([question.comes_to_front(), question.hear(false, true), question.comes_to_front()], [false; 3]);
        assert!(question.hear(true, true), "the first connected account brought no question");
    }

    #[test]
    fn no_question_waits_after_the_last_account_is_gone() {
        let question = Question::default();
        assert_eq!([question.hear(true, false), question.hear(false, false)], [false; 2]);
        assert!(!question.comes_to_front(), "the question came without a connected account");
    }

    #[test]
    fn a_pressed_notice_without_a_link_of_ours_opens_the_accounts() {
        let links = [Some("ownmcp://accounts/a%2Fb"), Some("https://example.com"), Some(""), None];
        assert_eq!(
            links.map(|link| link_or_accounts(link.map(str::to_owned))),
            ["ownmcp://accounts/a%2Fb", ACCOUNTS, ACCOUNTS, ACCOUNTS]
        );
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
                Some("You are signed out of LinkedIn (R&&D a)".to_owned()),
                Some("2 accounts need a sign-in".to_owned()),
                None
            ]
        );
    }
}
