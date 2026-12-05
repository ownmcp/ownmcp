use std::sync::{Mutex, MutexGuard};
use tauri::ipc::Channel;

pub const SCHEME: &str = "ownmcp://";

pub type Link = (u64, String);

#[derive(Default)]
pub struct Links(Mutex<Queue>);

#[derive(Default)]
struct Queue {
    given: u64,
    kept: Vec<Link>,
    listener: Option<Channel<Vec<Link>>>,
}

impl Links {
    #[cfg(test)]
    pub fn starting_with(urls: impl IntoIterator<Item = String>) -> Links {
        let links = Links::default();
        links.receive(urls);
        links
    }

    fn queue(&self) -> MutexGuard<'_, Queue> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn receive(&self, urls: impl IntoIterator<Item = String>) -> bool {
        let mut queue = self.queue();
        let mut fresh = Vec::new();
        for url in urls.into_iter().filter(|url| url.starts_with(SCHEME)) {
            queue.given += 1;
            fresh.push((queue.given, url));
        }
        if fresh.is_empty() {
            return false;
        }
        fresh.iter().for_each(|(number, _)| eprintln!("admitted {number}"));
        queue.kept.extend(fresh);
        if let Some(listener) = &queue.listener {
            let _ = listener.send(queue.kept.clone());
        }
        true
    }

    pub fn listen(&self, listener: Channel<Vec<Link>>) {
        let mut queue = self.queue();
        let _ = listener.send(queue.kept.clone());
        queue.listener = Some(listener);
    }

    pub fn release(&self) -> bool {
        self.queue().listener.take().is_some()
    }

    pub fn applied(&self, number: u64) {
        let mut queue = self.queue();
        if number > queue.given {
            return;
        }
        let (done, kept): (Vec<Link>, Vec<Link>) = std::mem::take(&mut queue.kept).into_iter().partition(|(kept, _)| *kept <= number);
        queue.kept = kept;
        done.iter().for_each(|(_, url)| handed(url));
    }
}

fn handed(url: &str) {
    eprintln!("link {url}");
}

#[cfg(test)]
mod tests {
    use super::{Link, Links};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use tauri::ipc::{Channel, InvokeResponseBody};

    type Seen = Arc<Mutex<Vec<String>>>;

    fn recording() -> (Channel<Vec<Link>>, Seen) {
        let seen: Seen = Arc::new(Mutex::new(Vec::new()));
        let record = seen.clone();
        let channel = Channel::new(move |body| {
            if let InvokeResponseBody::Json(json) = body {
                record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(json);
            }
            Ok(())
        });
        (channel, seen)
    }

    fn failing() -> Channel<Vec<Link>> {
        Channel::new(|_| Err(tauri::Error::WindowNotFound))
    }

    fn failing_once() -> (Channel<Vec<Link>>, Seen) {
        let seen: Seen = Arc::new(Mutex::new(Vec::new()));
        let record = seen.clone();
        let failed = AtomicBool::new(false);
        let channel = Channel::new(move |body| {
            if !failed.swap(true, Ordering::SeqCst) {
                return Err(tauri::Error::WindowNotFound);
            }
            if let InvokeResponseBody::Json(json) = body {
                record.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(json);
            }
            Ok(())
        });
        (channel, seen)
    }

    fn seen(seen: &Seen) -> Vec<String> {
        seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    fn first_message(links: &Links) -> String {
        let (listener, messages) = recording();
        links.listen(listener);
        seen(&messages).first().cloned().unwrap_or_default()
    }

    const GITHUB: &str = "ownmcp://integration/github";
    const LINEAR: &str = "ownmcp://integration/linear";
    const NOTION: &str = "ownmcp://integration/notion";

    #[test]
    fn the_links_before_the_listener_reach_it_as_its_first_message_and_later_links_follow() {
        let links = Links::starting_with([GITHUB.into(), "https://example.com".into()]);
        links.receive([LINEAR.into()]);
        let (listener, messages) = recording();
        links.listen(listener);
        links.receive([NOTION.into()]);
        assert_eq!(
            seen(&messages),
            [
                format!(r#"[[1,"{GITHUB}"],[2,"{LINEAR}"]]"#),
                format!(r#"[[1,"{GITHUB}"],[2,"{LINEAR}"],[3,"{NOTION}"]]"#)
            ]
        );
    }

    #[test]
    fn a_listener_without_earlier_links_gets_an_empty_first_message() {
        assert_eq!(first_message(&Links::default()), "[]");
    }

    #[test]
    fn a_link_sent_without_an_acknowledgement_reaches_the_next_listener_once() {
        let links = Links::default();
        let (listener, messages) = recording();
        links.listen(listener);
        links.receive([GITHUB.into()]);
        assert_eq!(seen(&messages), ["[]".to_string(), format!(r#"[[1,"{GITHUB}"]]"#)]);
        assert_eq!(first_message(&links), format!(r#"[[1,"{GITHUB}"]]"#));
    }

    #[test]
    fn a_link_kept_while_the_first_send_failed_travels_with_the_next_link() {
        let links = Links::starting_with([GITHUB.into()]);
        let (listener, messages) = failing_once();
        links.listen(listener);
        links.receive([LINEAR.into()]);
        assert_eq!(seen(&messages), [format!(r#"[[1,"{GITHUB}"],[2,"{LINEAR}"]]"#)]);
    }

    #[test]
    fn an_acknowledged_link_is_absent_from_a_later_message_to_the_same_listener() {
        let links = Links::default();
        let (listener, messages) = recording();
        links.listen(listener);
        links.receive([GITHUB.into()]);
        links.applied(1);
        links.receive([LINEAR.into()]);
        assert_eq!(
            seen(&messages),
            ["[]".to_string(), format!(r#"[[1,"{GITHUB}"]]"#), format!(r#"[[2,"{LINEAR}"]]"#)]
        );
    }

    #[test]
    fn an_acknowledged_link_is_not_sent_again() {
        let links = Links::default();
        links.listen(recording().0);
        links.receive([GITHUB.into()]);
        links.applied(1);
        assert_eq!(first_message(&links), "[]");
    }

    #[test]
    fn an_acknowledgement_drops_the_links_up_to_its_number() {
        let links = Links::starting_with([GITHUB.into(), LINEAR.into(), NOTION.into()]);
        links.applied(2);
        assert_eq!(first_message(&links), format!(r#"[[3,"{NOTION}"]]"#));
    }

    #[test]
    fn a_link_whose_send_fails_stays_for_the_next_listener() {
        let links = Links::default();
        links.listen(failing());
        links.receive([GITHUB.into()]);
        assert_eq!(first_message(&links), format!(r#"[[1,"{GITHUB}"]]"#));
    }

    #[test]
    fn an_acknowledgement_of_a_number_never_given_out_drops_nothing() {
        let links = Links::starting_with([GITHUB.into()]);
        links.applied(5);
        assert_eq!(first_message(&links), format!(r#"[[1,"{GITHUB}"]]"#));
    }
}
