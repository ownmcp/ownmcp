use crate::generated::{
    AutostartSetCause, AutostartSetCauseItem, AutostartSetCauseItemError, AutostartSetParams, AutostartSetResult, AutostartShowCause, AutostartShowCauseItem,
    AutostartShowCauseItemError, AutostartShowParams, AutostartShowResult,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Map, Value};

pub trait Autostart {
    fn enabled(&self) -> Result<bool, String>;
    fn set(&self, enabled: bool) -> Result<(), String>;
}

#[derive(Deserialize)]
struct Params<'a> {
    #[serde(borrow, default)]
    params: Option<&'a RawValue>,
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

fn set_unverified(reason: String) -> Failure {
    Failure::Cause(encoded(AutostartSetCause(vec![AutostartSetCauseItem::Die { defect: Value::String(reason) }])))
}

fn call(method: &str, params: Option<&RawValue>, autostart: &dyn Autostart) -> Result<Value, Failure> {
    match method {
        "autostart.show" => {
            let AutostartShowParams {} = parse(params)?;
            let enabled = autostart.enabled().map_err(show_refused)?;
            Ok(encoded(AutostartShowResult { enabled }))
        }
        "autostart.set" => {
            let AutostartSetParams { enabled } = parse(params)?;
            autostart.set(enabled).map_err(set_refused)?;
            let enabled = autostart.enabled().map_err(set_unverified)?;
            Ok(encoded(AutostartSetResult { enabled }))
        }
        _ => Err(Failure::UnknownMethod),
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

fn id_of(frame: &Map<String, Value>) -> Id {
    match frame.get("id") {
        None => Id::Absent,
        Some(id @ Value::String(_)) => Id::Valid(id.clone()),
        Some(Value::Number(number)) if number.is_i64() || number.is_u64() => Id::Valid(Value::Number(number.clone())),
        Some(_) => Id::Invalid,
    }
}

fn in_profile(frame: &Map<String, Value>) -> Option<&str> {
    let version = frame.get("jsonrpc").and_then(Value::as_str) == Some("2.0");
    let members = frame.keys().all(|key| MEMBERS.contains(&key.as_str()));
    frame.get("method").and_then(Value::as_str).filter(|_| version && members)
}

pub fn answer(input: &str, autostart: &dyn Autostart) -> Option<String> {
    let Ok(value) = serde_json::from_str::<Value>(input) else {
        return refuse(&Value::Null, Failure::Parse);
    };
    let Value::Object(frame) = &value else {
        return refuse(&Value::Null, Failure::InvalidRequest);
    };
    let (id, method) = match (id_of(frame), in_profile(frame)) {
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
    let Ok(Params { params }) = serde_json::from_str::<Params>(input) else {
        return refuse(&id, Failure::InvalidParams);
    };
    match call(method, params, autostart) {
        Ok(result) => reply(&id, Reply::Result(result)),
        Err(failure) => refuse(&id, failure),
    }
}
