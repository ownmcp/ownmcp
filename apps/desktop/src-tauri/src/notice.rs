use crate::need::{Change, escaped, report};
use ownmcp_control::generated::AccountInNeed;
use std::collections::HashMap;
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use zbus::MatchRule;
use zbus::blocking::{Connection, MessageIterator};
use zbus::message::{Message, Type};
use zbus::zvariant::{DynamicType, Value};

const SERVICE: &str = "org.freedesktop.Notifications";
const OBJECT: &str = "/org/freedesktop/Notifications";
const PRESSED: &str = "default";
const BUS: &str = "org.freedesktop.DBus";

#[derive(Clone, Default)]
struct Shown(Arc<Mutex<HashMap<u32, AccountInNeed>>>);

impl Shown {
    fn list(&self) -> MutexGuard<'_, HashMap<u32, AccountInNeed>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct Service {
    connection: Connection,
    owner: String,
    reads_markup: bool,
    shown: Shown,
}

pub fn start(open: impl Fn(String) + Clone + Send + 'static) -> Sender<Change> {
    let (sender, changes) = channel::<Change>();
    std::thread::spawn(move || {
        let mut service: Option<Service> = None;
        for Change { told, fine, done: _done } in changes {
            if let Some(service) = &service {
                fine.iter().for_each(|account| report(service.withdraw(account)));
            }
            for need in told {
                report(show(&mut service, need, &open));
            }
        }
    });
    sender
}

fn show(service: &mut Option<Service>, need: AccountInNeed, open: &(impl Fn(String) + Clone + Send + 'static)) -> zbus::Result<()> {
    let held = match service.take().filter(Service::is_there) {
        Some(held) => held,
        None => Service::connect(open.clone())?,
    };
    service.insert(held).show(need)
}

impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.connection.clone().close();
    }
}

impl Service {
    fn connect(open: impl Fn(String) + Send + 'static) -> zbus::Result<Service> {
        let connection = Connection::session()?;
        let answer = call(&connection, SERVICE, "GetCapabilities", &())?;
        let capabilities: Vec<String> = answer.body().deserialize()?;
        let owner = answer.header().sender().ok_or(zbus::Error::MissingField)?.to_string();
        let rule = MatchRule::builder()
            .msg_type(Type::Signal)
            .sender(owner.as_str())?
            .interface(SERVICE)?
            .path(OBJECT)?
            .build();
        let signals = MessageIterator::for_match_rule(rule, &connection, None)?;
        let shown = Shown::default();
        let listed = shown.clone();
        std::thread::spawn(move || {
            for signal in signals.map_while(Result::ok) {
                follow(&signal, &listed, &open);
            }
        });
        Ok(Service {
            connection,
            owner,
            reads_markup: capabilities.iter().any(|capability| capability == "body-markup"),
            shown,
        })
    }

    fn is_there(&self) -> bool {
        self.connection
            .call_method(Some(BUS), "/org/freedesktop/DBus", Some(BUS), "GetNameOwner", &SERVICE)
            .and_then(|answer| answer.body().deserialize::<String>())
            .is_ok_and(|owner| owner == self.owner)
    }

    fn show(&self, need: AccountInNeed) -> zbus::Result<()> {
        let text = if self.reads_markup { escaped(&need.text) } else { need.text.clone() };
        let hints = HashMap::<&str, Value>::new();
        let notice = ("OwnMCP", 0_u32, "ownmcp", need.title.clone(), text, vec![PRESSED, "Open OwnMCP"], hints, -1_i32);
        let mut shown = self.shown.list();
        let number = call(&self.connection, &self.owner, "Notify", &notice)?.body().deserialize()?;
        shown.insert(number, need);
        Ok(())
    }

    fn withdraw(&self, account: &str) -> zbus::Result<()> {
        let mut shown = self.shown.list();
        let number = shown.iter().find(|(_, need)| need.account == account).map(|(number, _)| *number);
        if let Some(number) = number {
            shown.remove(&number);
            call(&self.connection, &self.owner, "CloseNotification", &number)?;
        }
        Ok(())
    }
}

fn call(connection: &Connection, service: &str, method: &str, body: &(impl serde::Serialize + DynamicType)) -> zbus::Result<Message> {
    connection.call_method(Some(service), OBJECT, Some(SERVICE), method, body)
}

fn follow(signal: &Message, shown: &Shown, open: &impl Fn(String)) {
    let header = signal.header();
    match header.member().map(|member| member.as_str()) {
        Some("ActionInvoked") => {
            let link = signal
                .body()
                .deserialize::<(u32, String)>()
                .ok()
                .filter(|(_, action)| action == PRESSED)
                .and_then(|(number, _)| Some(shown.list().get(&number)?.link.clone()));
            if let Some(link) = link {
                open(link);
            }
        }
        Some("NotificationClosed") => {
            if let Ok((number, _)) = signal.body().deserialize::<(u32, u32)>() {
                shown.list().remove(&number);
            }
        }
        _ => {}
    }
}
