use std::sync::{Mutex, MutexGuard};
use tauri::ipc::Channel;

pub const SCHEME: &str = "ownmcp://";
pub const URI_BYTES: usize = 8192;
pub const QUEUED_LINKS: usize = 64;
pub const QUEUED_BYTES: usize = 65536;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Place {
    Default,
    Settings,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(untagged)]
pub enum Entry {
    Link(String),
    Place { place: Place },
}

impl Entry {
    fn bytes(&self) -> usize {
        match self {
            Entry::Link(url) => url.len(),
            Entry::Place { place: Place::Default } => "default".len(),
            Entry::Place { place: Place::Settings } => "settings".len(),
        }
    }
}

pub type Link = (u64, Entry);

pub type Delivery = (u64, Vec<Link>);

#[derive(Default)]
pub struct Links(Mutex<Queue>);

#[derive(Default)]
struct Queue {
    given: u64,
    kept: Vec<Link>,
    subscriptions: u64,
    listener: Option<Listener>,
    keeps: bool,
}

struct Listener {
    channel: Channel<Delivery>,
    subscription: u64,
    delivered: u64,
}

impl Queue {
    fn refusal(&self, entry: &Entry) -> Option<&'static str> {
        let queued: usize = self.kept.iter().map(|(_, kept)| kept.bytes()).sum();
        if entry.bytes() > URI_BYTES {
            Some("oversized")
        } else if self.kept.len() >= QUEUED_LINKS || queued + entry.bytes() > QUEUED_BYTES {
            Some("full")
        } else {
            None
        }
    }

    fn send(&mut self) {
        if self.keeps {
            return;
        }
        let Some(listener) = &mut self.listener else { return };
        if listener.channel.send((listener.subscription, self.kept.clone())).is_ok() {
            listener.delivered = self.kept.last().map_or(listener.delivered, |(number, _)| *number);
        }
    }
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
        self.admit(urls.into_iter().filter(|url| url.starts_with(SCHEME)).map(Entry::Link))
    }

    pub fn place(&self, place: Place) -> bool {
        self.admit([Entry::Place { place }])
    }

    fn admit(&self, entries: impl IntoIterator<Item = Entry>) -> bool {
        let mut queue = self.queue();
        let mut admitted = false;
        for entry in entries {
            queue.given += 1;
            let number = queue.given;
            match queue.refusal(&entry) {
                Some(reason) => eprintln!("refused {number} {reason}"),
                None => {
                    eprintln!("admitted {number}");
                    queue.kept.push((number, entry));
                    admitted = true;
                }
            }
        }
        if admitted {
            queue.send();
        }
        admitted
    }

    pub fn listen(&self, channel: Channel<Delivery>) {
        let mut queue = self.queue();
        queue.subscriptions += 1;
        let subscription = queue.subscriptions;
        queue.listener = Some(Listener {
            channel,
            subscription,
            delivered: 0,
        });
        queue.send();
    }

    pub fn release(&self) -> bool {
        self.queue().listener.take().is_some()
    }

    pub fn keep(&self) {
        self.queue().keeps = true;
    }

    pub fn kept(&self) -> Vec<String> {
        self.queue()
            .kept
            .iter()
            .filter_map(|(_, entry)| match entry {
                Entry::Link(url) => Some(url.clone()),
                Entry::Place { .. } => None,
            })
            .collect()
    }

    pub fn applied(&self, subscription: u64, number: u64) {
        let mut queue = self.queue();
        let delivered = queue
            .listener
            .as_ref()
            .filter(|listener| listener.subscription == subscription)
            .map_or(0, |listener| listener.delivered);
        if number > delivered {
            return;
        }
        let (done, kept): (Vec<Link>, Vec<Link>) = std::mem::take(&mut queue.kept).into_iter().partition(|(kept, _)| *kept <= number);
        queue.kept = kept;
        done.iter().for_each(|(number, _)| eprintln!("retired {number}"));
    }
}

#[cfg(test)]
mod tests {
    use super::{Delivery, Links, Place, QUEUED_BYTES, QUEUED_LINKS, SCHEME, URI_BYTES};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use tauri::ipc::{Channel, InvokeResponseBody};

    type Seen = Arc<Mutex<Vec<String>>>;

    fn recording() -> (Channel<Delivery>, Seen) {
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

    fn failing() -> Channel<Delivery> {
        Channel::new(|_| Err(tauri::Error::WindowNotFound))
    }

    fn failing_once() -> (Channel<Delivery>, Seen) {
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

    fn link(bytes: usize) -> String {
        format!("{SCHEME}{}", "a".repeat(bytes - SCHEME.len()))
    }

    const GITHUB: &str = "ownmcp://integration/github";
    const LINEAR: &str = "ownmcp://integration/linear";
    const NOTION: &str = "ownmcp://integration/notion";

    #[test]
    fn a_link_that_arrives_while_the_app_closes_stays_kept_and_reaches_no_page() {
        let links = Links::default();
        let (channel, seen) = recording();
        links.listen(channel);
        let before = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).len();
        links.keep();
        links.place(Place::Settings);
        links.receive([format!("{SCHEME}settings"), "https://example.com".to_owned()]);
        links.applied(1, 2);
        assert_eq!(links.kept(), [format!("{SCHEME}settings")]);
        assert_eq!(seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).len(), before);
    }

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
                format!(r#"[1,[[1,"{GITHUB}"],[2,"{LINEAR}"]]]"#),
                format!(r#"[1,[[1,"{GITHUB}"],[2,"{LINEAR}"],[3,"{NOTION}"]]]"#)
            ]
        );
    }

    #[test]
    fn a_listener_without_earlier_links_gets_an_empty_first_message() {
        assert_eq!(first_message(&Links::default()), "[1,[]]");
    }

    #[test]
    fn a_link_sent_without_an_acknowledgement_reaches_the_next_listener_once() {
        let links = Links::default();
        let (listener, messages) = recording();
        links.listen(listener);
        links.receive([GITHUB.into()]);
        assert_eq!(seen(&messages), ["[1,[]]".to_string(), format!(r#"[1,[[1,"{GITHUB}"]]]"#)]);
        assert_eq!(first_message(&links), format!(r#"[2,[[1,"{GITHUB}"]]]"#));
    }

    #[test]
    fn a_link_kept_while_the_first_send_failed_travels_with_the_next_link() {
        let links = Links::starting_with([GITHUB.into()]);
        let (listener, messages) = failing_once();
        links.listen(listener);
        links.receive([LINEAR.into()]);
        assert_eq!(seen(&messages), [format!(r#"[1,[[1,"{GITHUB}"],[2,"{LINEAR}"]]]"#)]);
    }

    #[test]
    fn an_acknowledged_link_is_absent_from_a_later_message_to_the_same_listener() {
        let links = Links::default();
        let (listener, messages) = recording();
        links.listen(listener);
        links.receive([GITHUB.into()]);
        links.applied(1, 1);
        links.receive([LINEAR.into()]);
        assert_eq!(
            seen(&messages),
            ["[1,[]]".to_string(), format!(r#"[1,[[1,"{GITHUB}"]]]"#), format!(r#"[1,[[2,"{LINEAR}"]]]"#)]
        );
    }

    #[test]
    fn an_acknowledged_link_is_not_sent_again() {
        let links = Links::default();
        links.listen(recording().0);
        links.receive([GITHUB.into()]);
        links.applied(1, 1);
        assert_eq!(first_message(&links), "[2,[]]");
    }

    #[test]
    fn an_acknowledgement_drops_the_delivered_links_up_to_its_number() {
        let links = Links::starting_with([GITHUB.into(), LINEAR.into(), NOTION.into()]);
        links.listen(recording().0);
        links.applied(1, 2);
        assert_eq!(first_message(&links), format!(r#"[2,[[3,"{NOTION}"]]]"#));
    }

    #[test]
    fn a_link_whose_send_fails_stays_for_the_next_listener() {
        let links = Links::default();
        links.listen(failing());
        links.receive([GITHUB.into()]);
        assert_eq!(first_message(&links), format!(r#"[2,[[1,"{GITHUB}"]]]"#));
    }

    #[test]
    fn an_acknowledgement_of_a_link_never_delivered_drops_nothing() {
        let links = Links::default();
        links.listen(failing());
        links.receive([GITHUB.into()]);
        links.applied(1, 1);
        links.applied(1, 5);
        assert_eq!(first_message(&links), format!(r#"[2,[[1,"{GITHUB}"]]]"#));
    }

    #[test]
    fn an_acknowledgement_without_a_listener_drops_nothing() {
        let links = Links::default();
        links.listen(recording().0);
        links.receive([GITHUB.into()]);
        links.release();
        links.applied(1, 1);
        assert_eq!(first_message(&links), format!(r#"[2,[[1,"{GITHUB}"]]]"#));
    }

    #[test]
    fn an_acknowledgement_from_an_earlier_listener_drops_nothing() {
        let links = Links::default();
        links.listen(recording().0);
        links.receive([GITHUB.into()]);
        links.listen(recording().0);
        links.applied(1, 1);
        assert_eq!(first_message(&links), format!(r#"[3,[[1,"{GITHUB}"]]]"#));
    }

    #[test]
    fn a_link_of_the_largest_size_is_kept_and_one_byte_more_is_refused() {
        let links = Links::default();
        assert!(links.receive([link(URI_BYTES)]));
        assert!(!links.receive([link(URI_BYTES + 1)]));
        assert_eq!(first_message(&links), format!(r#"[1,[[1,"{}"]]]"#, link(URI_BYTES)));
    }

    #[test]
    fn the_queue_keeps_its_largest_count_of_links_and_refuses_the_next() {
        let links = Links::default();
        for _ in 0..QUEUED_LINKS {
            assert!(links.receive([GITHUB.into()]));
        }
        assert!(!links.receive([GITHUB.into()]));
    }

    fn queued(bytes: usize) -> Links {
        let links = Links::default();
        let full = bytes / URI_BYTES;
        for _ in 0..full {
            links.receive([link(URI_BYTES)]);
        }
        links.receive([link(bytes - full * URI_BYTES)]);
        links
    }

    #[test]
    fn the_queue_keeps_its_largest_count_of_bytes_and_refuses_the_next_byte() {
        assert!(queued(QUEUED_BYTES - SCHEME.len()).receive([SCHEME.to_string()]));
        assert!(!queued(QUEUED_BYTES - SCHEME.len() + 1).receive([SCHEME.to_string()]));
    }

    #[test]
    fn a_retired_link_frees_its_place_in_the_queue() {
        let links = Links::default();
        links.listen(recording().0);
        for _ in 0..QUEUED_LINKS {
            links.receive([GITHUB.into()]);
        }
        links.applied(1, 1);
        assert!(links.receive([GITHUB.into()]));
    }

    #[test]
    fn a_place_shares_the_numbers_and_the_order_of_the_links() {
        let links = Links::starting_with([GITHUB.into()]);
        assert!(links.place(Place::Settings));
        links.receive([LINEAR.into()]);
        assert_eq!(
            first_message(&links),
            format!(r#"[1,[[1,"{GITHUB}"],[2,{{"place":"settings"}}],[3,"{LINEAR}"]]]"#)
        );
    }

    #[test]
    fn a_place_sent_without_an_acknowledgement_reaches_the_next_listener_once() {
        let links = Links::default();
        links.listen(recording().0);
        links.place(Place::Default);
        links.receive([GITHUB.into()]);
        links.release();
        let (listener, messages) = recording();
        links.listen(listener);
        links.applied(2, 2);
        links.receive([LINEAR.into()]);
        assert_eq!(
            seen(&messages),
            [format!(r#"[2,[[1,{{"place":"default"}}],[2,"{GITHUB}"]]]"#), format!(r#"[2,[[3,"{LINEAR}"]]]"#)]
        );
    }

    #[test]
    fn an_argument_that_reads_like_a_place_arrives_as_a_link_or_not_at_all() {
        let links = Links::default();
        links.receive([r#"{"place":"settings"}"#.into(), "ownmcp://place/settings".into()]);
        assert_eq!(first_message(&links), r#"[1,[[1,"ownmcp://place/settings"]]]"#);
    }

    #[test]
    fn a_full_queue_refuses_a_place() {
        let links = Links::default();
        for _ in 0..QUEUED_LINKS {
            links.receive([GITHUB.into()]);
        }
        assert!(!links.place(Place::Settings));
    }
}
