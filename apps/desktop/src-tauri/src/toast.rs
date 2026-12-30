use crate::need::{Change, Notice, escaped, report};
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
            change.told.iter().for_each(|notice| report(show(&app, notice)));
        }
    });
    sender
}

fn take_back(app: &HSTRING, account: &str) -> Result<()> {
    ToastNotificationManager::History()?.RemoveGroupedTagWithId(&HSTRING::from(account), &HSTRING::from(GROUP), app)
}

fn show(app: &HSTRING, notice: &Notice) -> Result<()> {
    let content = XmlDocument::new()?;
    content.LoadXml(&HSTRING::from(document(notice)))?;
    let toast = ToastNotification::CreateToastNotification(&content)?;
    toast.SetTag(&HSTRING::from(&notice.id))?;
    toast.SetGroup(&HSTRING::from(GROUP))?;
    ToastNotificationManager::CreateToastNotifierWithId(app)?.Show(&toast)
}

fn document(notice: &Notice) -> String {
    format!(
        r#"<toast activationType="protocol" launch="{}"><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual></toast>"#,
        escaped(&notice.link),
        escaped(&notice.title),
        escaped(&notice.text)
    )
}

#[cfg(test)]
mod tests {
    use super::{HSTRING, Notice, XmlDocument, document};

    #[test]
    fn a_toast_keeps_the_words_and_the_link_of_its_notice() {
        let notice = Notice {
            id: "a1".to_owned(),
            link: "ownmcp://accounts/a1?x=1&y=2".to_owned(),
            title: "You are signed out of R&D".to_owned(),
            text: "\"<b>Work</b>\" & 'Home': Sign in again.".to_owned(),
        };
        let content = XmlDocument::new().unwrap();
        content.LoadXml(&HSTRING::from(document(&notice))).unwrap();
        let toast = content.DocumentElement().unwrap();
        assert_eq!(toast.GetAttribute(&HSTRING::from("activationType")).unwrap(), "protocol");
        assert_eq!(toast.GetAttribute(&HSTRING::from("launch")).unwrap().to_string(), notice.link);
        let texts = content.GetElementsByTagName(&HSTRING::from("text")).unwrap();
        let words = [0, 1].map(|at| texts.Item(at).unwrap().InnerText().unwrap().to_string());
        assert_eq!(words, [notice.title, notice.text]);
    }
}
