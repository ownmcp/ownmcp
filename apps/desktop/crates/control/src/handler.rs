use crate::generated::{
    AccountInNeed, AccountsNeedParams, AccountsNeedResult, AssistantArrivedParams, AssistantArrivedResult, AutostartSetCause, AutostartSetCauseItem,
    AutostartSetCauseItemError, AutostartSetParams, AutostartSetResult, AutostartShowCause, AutostartShowCauseItem, AutostartShowCauseItemError,
    AutostartShowParams, AutostartShowResult, EngineBusyParams, EngineBusyResult, FolderOpenParams, FolderOpenResult, FolderOpenResultResult,
    RegistryRefreshParams, RegistryRefreshResult, RegistryShowParams, RegistryShowResult, RegistryState, UpdatesSetCause, UpdatesSetCauseItem,
    UpdatesSetCauseItemError, UpdatesSetParams, UpdatesSetResult, UpdatesShowParams, UpdatesShowResult,
};
use serde::de::{DeserializeOwned, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use serde_json::value::RawValue;
use std::fmt;

pub trait Autostart {
    fn enabled(&self) -> Result<bool, String>;
    fn set(&self, enabled: bool) -> Result<(), String>;
}

pub trait UpdateSetting {
    fn updates(&self) -> bool;
    fn set_updates(&self, enabled: bool) -> Result<(), String>;
}

pub trait Registry {
    fn state(&self) -> RegistryState;
    fn refresh(&self);
}

pub trait Needs {
    fn need(&self, accounts: Vec<AccountInNeed>, connected: bool);
}

pub trait Arrivals {
    fn arrived(&self, assistant: AssistantArrivedParams) -> bool;
}

pub trait Folders {
    fn open_folder(&self, folder: String, answer: Box<dyn FnOnce(FolderOpenResultResult) + Send>);
}

pub trait Work {
    fn busy(&self, busy: bool);
}

pub trait Shell: Autostart + UpdateSetting + Registry + Needs + Arrivals + Folders + Work {}

impl<T: Autostart + UpdateSetting + Registry + Needs + Arrivals + Folders + Work> Shell for T {}

struct Members<'a>(Vec<(String, &'a RawValue)>);

impl<'de: 'a, 'a> Deserialize<'de> for Members<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Ordered<'a>(std::marker::PhantomData<&'a ()>);

        impl<'de: 'a, 'a> Visitor<'de> for Ordered<'a> {
            type Value = Members<'a>;

            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a JSON object")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut members = Vec::new();
                while let Some(member) = map.next_entry::<String, &'de RawValue>()? {
                    members.push(member);
                }
                Ok(Members(members))
            }
        }

        deserializer.deserialize_map(Ordered(std::marker::PhantomData))
    }
}

enum Member<'a> {
    Absent,
    Once(&'a RawValue),
    Repeated,
}

impl<'a> Members<'a> {
    fn get(&self, name: &str) -> Member<'a> {
        let mut found = self.0.iter().filter(|(key, _)| key == name).map(|(_, value)| *value);
        match (found.next(), found.next()) {
            (None, _) => Member::Absent,
            (Some(value), None) => Member::Once(value),
            (Some(_), Some(_)) => Member::Repeated,
        }
    }

    fn value(&self, name: &str) -> Option<Value> {
        match self.get(name) {
            Member::Once(raw) => serde_json::from_str(raw.get()).ok(),
            Member::Absent | Member::Repeated => None,
        }
    }
}

#[derive(Serialize)]
struct Response<'a> {
    jsonrpc: &'static str,
    id: &'a Value,
    #[serde(flatten)]
    reply: Reply,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Reply {
    Result(Value),
    Error(WireError),
}

#[derive(Serialize)]
struct WireError {
    #[serde(rename = "_tag", skip_serializing_if = "Option::is_none")]
    tag: Option<&'static str>,
    code: i32,
    message: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

#[derive(Serialize)]
struct Control {
    jsonrpc: &'static str,
    method: &'static str,
}

const PING: &str = "@effect/rpc/Ping";
const MEMBERS: [&str; 9] = ["jsonrpc", "id", "method", "params", "headers", "discard", "traceId", "spanId", "sampled"];

enum Failure {
    Cause(Value),
    Parse,
    InvalidRequest,
    InvalidParams,
    UnknownMethod,
}

impl Failure {
    fn wire(self) -> WireError {
        let (tag, code, message, data) = match self {
            Failure::Cause(cause) => (Some("Cause"), 0, "The shell refused the call.", Some(cause)),
            Failure::Parse => (None, -32700, "Parse error", None),
            Failure::InvalidRequest => (None, -32600, "Invalid Request", None),
            Failure::InvalidParams => (None, -32602, "Invalid params", None),
            Failure::UnknownMethod => (None, -32601, "Method not found", None),
        };
        WireError { tag, code, message, data }
    }
}

fn parse<T: DeserializeOwned>(params: Option<&RawValue>) -> Result<T, Failure> {
    let params = params.ok_or(Failure::InvalidParams)?;
    if !params.get().trim_start().starts_with('{') {
        return Err(Failure::InvalidParams);
    }
    serde_json::from_str(params.get()).map_err(|_| Failure::InvalidParams)
}

fn encoded<T: Serialize>(value: T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

fn show_refused(reason: String) -> Failure {
    Failure::Cause(encoded(AutostartShowCause(vec![AutostartShowCauseItem::Fail {
        error: AutostartShowCauseItemError::SettingRefused(reason),
    }])))
}

fn set_refused(reason: String) -> Failure {
    Failure::Cause(encoded(AutostartSetCause(vec![AutostartSetCauseItem::Fail {
        error: AutostartSetCauseItemError::SettingRefused(reason),
    }])))
}

fn updates_refused(reason: String) -> Failure {
    Failure::Cause(encoded(UpdatesSetCause(vec![UpdatesSetCauseItem::Fail {
        error: UpdatesSetCauseItemError::SettingRefused(reason),
    }])))
}

fn set_unverified(reason: String) -> Failure {
    Failure::Cause(encoded(AutostartSetCause(vec![AutostartSetCauseItem::Die { defect: Value::String(reason) }])))
}

fn call(method: &str, params: Option<&RawValue>, shell: &dyn Shell) -> Result<Value, Failure> {
    match method {
        "autostart.show" => {
            let AutostartShowParams {} = parse(params)?;
            let enabled = shell.enabled().map_err(show_refused)?;
            Ok(encoded(AutostartShowResult { enabled }))
        }
        "autostart.set" => {
            let AutostartSetParams { enabled } = parse(params)?;
            shell.set(enabled).map_err(set_refused)?;
            let enabled = shell.enabled().map_err(set_unverified)?;
            Ok(encoded(AutostartSetResult { enabled }))
        }
        "updates.show" => {
            let UpdatesShowParams {} = parse(params)?;
            Ok(encoded(UpdatesShowResult { enabled: shell.updates() }))
        }
        "updates.set" => {
            let UpdatesSetParams { enabled } = parse(params)?;
            shell.set_updates(enabled).map_err(updates_refused)?;
            Ok(encoded(UpdatesSetResult { enabled: shell.updates() }))
        }
        "registry.show" => {
            let RegistryShowParams {} = parse(params)?;
            Ok(encoded(RegistryShowResult(shell.state())))
        }
        "registry.refresh" => {
            let RegistryRefreshParams {} = parse(params)?;
            shell.refresh();
            Ok(encoded(RegistryRefreshResult(shell.state())))
        }
        "accounts.need" => {
            let AccountsNeedParams { accounts, connected } = parse(params)?;
            let held = i64::try_from(accounts.len()).unwrap_or(i64::MAX);
            shell.need(accounts, connected);
            Ok(encoded(AccountsNeedResult { held }))
        }
        "engine.busy" => {
            let EngineBusyParams { busy } = parse(params)?;
            shell.busy(busy);
            Ok(encoded(EngineBusyResult { held: busy }))
        }
        "assistant.arrived" => {
            let assistant: AssistantArrivedParams = parse(params)?;
            let taken = shell.arrived(assistant);
            Ok(encoded(AssistantArrivedResult { taken }))
        }
        _ => Err(Failure::UnknownMethod),
    }
}

fn open_folder(id: Value, params: Option<&RawValue>, shell: &dyn Shell, later: impl FnOnce(String) + Send + 'static) -> Option<String> {
    match parse(params) {
        Ok(FolderOpenParams { folder }) => {
            let answer = move |result| {
                if let Some(line) = reply(&id, Reply::Result(encoded(FolderOpenResult { result }))) {
                    later(line);
                }
            };
            shell.open_folder(folder, Box::new(answer));
            None
        }
        Err(failure) => refuse(&id, failure),
    }
}

fn line<T: Serialize>(value: &T) -> Option<String> {
    serde_json::to_string(value).ok()
}

fn reply(id: &Value, reply: Reply) -> Option<String> {
    line(&Response { jsonrpc: "2.0", id, reply })
}

fn refuse(id: &Value, failure: Failure) -> Option<String> {
    reply(id, Reply::Error(failure.wire()))
}

enum Id {
    Absent,
    Valid(Value),
    Invalid,
}

fn id_of(frame: &Members) -> Id {
    match (frame.get("id"), frame.value("id")) {
        (Member::Absent, _) => Id::Absent,
        (Member::Once(_), Some(id @ Value::String(_))) => Id::Valid(id),
        (Member::Once(_), Some(Value::Number(number))) if number.is_i64() || number.is_u64() => Id::Valid(Value::Number(number)),
        _ => Id::Invalid,
    }
}

fn in_profile(frame: &Members) -> Option<String> {
    let version = frame.value("jsonrpc") == Some(Value::from("2.0"));
    let members = frame.0.iter().all(|(key, _)| MEMBERS.contains(&key.as_str()));
    match frame.value("method") {
        Some(Value::String(method)) if version && members => Some(method),
        _ => None,
    }
}

pub fn answer(input: &str, shell: &dyn Shell, later: impl FnOnce(String) + Send + 'static) -> Option<String> {
    let Ok(raw) = serde_json::from_str::<&RawValue>(input) else {
        return refuse(&Value::Null, Failure::Parse);
    };
    let Ok(frame) = serde_json::from_str::<Members>(raw.get()) else {
        return refuse(&Value::Null, Failure::InvalidRequest);
    };
    let (id, method) = match (id_of(&frame), in_profile(&frame)) {
        (Id::Invalid, _) | (Id::Absent, None) => return refuse(&Value::Null, Failure::InvalidRequest),
        (Id::Valid(id), None) => return refuse(&id, Failure::InvalidRequest),
        (Id::Absent, Some(method)) => {
            return (method == PING)
                .then(|| {
                    line(&Control {
                        jsonrpc: "2.0",
                        method: "@effect/rpc/Pong",
                    })
                })
                .flatten();
        }
        (Id::Valid(id), Some(method)) => (id, method),
    };
    let params = match frame.get("params") {
        Member::Absent => None,
        Member::Once(params) => Some(params),
        Member::Repeated => return refuse(&id, Failure::InvalidParams),
    };
    if method == "folder.open" {
        return open_folder(id, params, shell, later);
    }
    match call(&method, params, shell) {
        Ok(result) => reply(&id, Reply::Result(result)),
        Err(failure) => refuse(&id, failure),
    }
}
