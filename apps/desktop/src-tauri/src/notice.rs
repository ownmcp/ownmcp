use crate::need::{Change, Notice, escaped, report};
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
struct Shown(Arc<Mutex<HashMap<u32, Notice>>>);

impl Shown {
    fn list(&self) -> MutexGuard<'_, HashMap<u32, Notice>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct Service {
    connection: Connection,
    owner: String,
    reads_markup: bool,
    shown: Shown,
}

pub struct Press {
    pub link: String,
    pub token: Option<String>,
}

pub fn start(open: impl Fn(Press) + Clone + Send + 'static) -> Sender<Change> {
    let (sender, changes) = channel::<Change>();
    std::thread::spawn(move || {
        let mut service: Option<Service> = None;
        for Change { told, fine, done, .. } in changes {
            if let Some(service) = &service {
                let ends = if done.is_some() { service.open() } else { fine };
                ends.iter().for_each(|id| report(service.withdraw(id)));
            }
            for notice in told {
                report(show(&mut service, notice, &open));
            }
        }
    });
    sender
}

fn show(service: &mut Option<Service>, notice: Notice, open: &(impl Fn(Press) + Clone + Send + 'static)) -> zbus::Result<()> {
    let held = match service.take().filter(Service::is_there) {
        Some(held) => held,
        None => Service::connect(open.clone())?,
    };
    service.insert(held).show(notice)
}

impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.connection.clone().close();
    }
}

impl Service {
    fn connect(open: impl Fn(Press) + Send + 'static) -> zbus::Result<Service> {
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
            let mut token = None;
            for signal in signals.map_while(Result::ok) {
                follow(&signal, &listed, &mut token, &open);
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

    fn open(&self) -> Vec<String> {
        self.shown.list().values().map(|notice| notice.id.clone()).collect()
    }

    fn show(&self, notice: Notice) -> zbus::Result<()> {
        let text = if self.reads_markup { escaped(&notice.text) } else { notice.text.clone() };
        let hints = HashMap::from([("desktop-entry", Value::from("ownmcp"))]);
        let words = (
            "OwnMCP",
            0_u32,
            "ownmcp",
            notice.title.clone(),
            text,
            vec![PRESSED, "Open OwnMCP"],
            hints,
            -1_i32,
        );
        let mut shown = self.shown.list();
        let number = call(&self.connection, &self.owner, "Notify", &words)?.body().deserialize()?;
        shown.insert(number, notice);
        Ok(())
    }

    fn withdraw(&self, id: &str) -> zbus::Result<()> {
        let mut shown = self.shown.list();
        let number = shown.iter().find(|(_, notice)| notice.id == id).map(|(number, _)| *number);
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

fn follow(signal: &Message, shown: &Shown, token: &mut Option<(u32, String)>, open: &impl Fn(Press)) {
    let header = signal.header();
    match header.member().map(|member| member.as_str()) {
        Some("ActivationToken") => *token = signal.body().deserialize().ok(),
        Some("ActionInvoked") => {
            let token = token.take();
            let press = signal
                .body()
                .deserialize::<(u32, String)>()
                .ok()
                .filter(|(_, action)| action == PRESSED)
                .and_then(|(number, _)| {
                    Some(Press {
                        link: shown.list().get(&number)?.link.clone(),
                        token: token.and_then(|(given, token)| (given == number).then_some(token)),
                    })
                });
            if let Some(press) = press {
                open(press);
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
