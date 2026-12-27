use crate::need::{Change, escaped, report};
use ownmcp_control::generated::AccountInNeed;
use std::sync::mpsc::{Sender, channel};
use windows::Data::Xml::Dom::XmlDocument;
use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
use windows::core::{HSTRING, Result};

const GROUP: &str = "accounts";

pub fn start(app: &str) -> Sender<Change> {
    let app = HSTRING::from(app);
    let (sender, changes) = channel::<Change>();
    std::thread::spawn(move || {
        for change in changes {
            change.fine.iter().for_each(|account| report(take_back(&app, account)));
            change.told.iter().for_each(|need| report(show(&app, need)));
        }
    });
    sender
}

fn take_back(app: &HSTRING, account: &str) -> Result<()> {
    ToastNotificationManager::History()?.RemoveGroupedTagWithId(&HSTRING::from(account), &HSTRING::from(GROUP), app)
}

fn show(app: &HSTRING, need: &AccountInNeed) -> Result<()> {
    let content = XmlDocument::new()?;
    content.LoadXml(&HSTRING::from(document(need)))?;
    let toast = ToastNotification::CreateToastNotification(&content)?;
    toast.SetTag(&HSTRING::from(&need.account))?;
    toast.SetGroup(&HSTRING::from(GROUP))?;
    ToastNotificationManager::CreateToastNotifierWithId(app)?.Show(&toast)
}

fn document(need: &AccountInNeed) -> String {
    format!(
        r#"<toast activationType="protocol" launch="{}"><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual></toast>"#,
        escaped(&need.link),
        escaped(&need.title),
        escaped(&need.text)
    )
}

#[cfg(test)]
mod tests {
    use super::{AccountInNeed, HSTRING, XmlDocument, document};

    #[test]
    fn a_toast_keeps_the_words_and_the_link_of_the_account() {
        let need = AccountInNeed {
            account: "a1".to_owned(),
            link: "ownmcp://accounts/a1?x=1&y=2".to_owned(),
            name: "\"<b>Work</b>\" & 'Home'".to_owned(),
            title: "You are signed out of R&D".to_owned(),
            text: "\"<b>Work</b>\" & 'Home': Sign in again.".to_owned(),
        };
        let content = XmlDocument::new().unwrap();
        content.LoadXml(&HSTRING::from(document(&need))).unwrap();
        let toast = content.DocumentElement().unwrap();
        assert_eq!(toast.GetAttribute(&HSTRING::from("activationType")).unwrap(), "protocol");
        assert_eq!(toast.GetAttribute(&HSTRING::from("launch")).unwrap().to_string(), need.link);
        let texts = content.GetElementsByTagName(&HSTRING::from("text")).unwrap();
        let words = [0, 1].map(|at| texts.Item(at).unwrap().InnerText().unwrap().to_string());
        assert_eq!(words, [need.title, need.text]);
    }
}
