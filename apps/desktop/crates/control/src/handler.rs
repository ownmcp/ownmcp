use crate::generated::{
    AutostartSetCause, AutostartSetCauseItem, AutostartSetCauseItemError, AutostartSetParams, AutostartSetResult, AutostartShowCause, AutostartShowCauseItem,
    AutostartShowCauseItemError, AutostartShowParams, AutostartShowResult,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub trait Autostart {
    fn enabled(&self) -> Result<bool, String>;
    fn set(&self, enabled: bool) -> Result<(), String>;
}

#[derive(Deserialize)]
struct Frame {
    jsonrpc: String,
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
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
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

#[derive(Serialize)]
struct Control {
    jsonrpc: &'static str,
    method: &'static str,
}

const PING: &str = "@effect/rpc/Ping";
const CONTROL: &str = "@effect/rpc/";

enum Failure {
    Cause(Value),
    InvalidParams,
    UnknownMethod,
}

impl Failure {
    fn wire(self) -> WireError {
        match self {
            Failure::Cause(cause) => WireError {
                tag: Some("Cause"),
                code: 0,
                message: cause.to_string(),
                data: Some(cause),
            },
            Failure::InvalidParams => WireError {
                tag: None,
                code: -32602,
                message: "Invalid params".into(),
                data: None,
            },
            Failure::UnknownMethod => WireError {
                tag: None,
                code: -32601,
                message: "Method not found".into(),
                data: None,
            },
        }
    }
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, Failure> {
    if params.is_array() {
        return Err(Failure::InvalidParams);
    }
    serde_json::from_value(params).map_err(|_| Failure::InvalidParams)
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

fn call(method: &str, params: Value, autostart: &dyn Autostart) -> Result<Value, Failure> {
    match method {
        "autostart.show" => {
            let AutostartShowParams(()) = parse(params)?;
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

pub fn answer(input: &str, autostart: &dyn Autostart) -> Option<String> {
    let Ok(frame) = serde_json::from_str::<Frame>(input) else {
        return line(&Response {
            jsonrpc: "2.0",
            id: &Value::Null,
            reply: Reply::Error(WireError {
                tag: None,
                code: -32700,
                message: "Parse error".into(),
                data: None,
            }),
        });
    };
    if frame.jsonrpc != "2.0" {
        return None;
    }
    let Some(id) = frame.id else {
        return (frame.method == PING)
            .then(|| {
                line(&Control {
                    jsonrpc: "2.0",
                    method: "@effect/rpc/Pong",
                })
            })
            .flatten();
    };
    if frame.method.starts_with(CONTROL) {
        return None;
    }
    let reply = match call(&frame.method, frame.params, autostart) {
        Ok(result) => Reply::Result(result),
        Err(failure) => Reply::Error(failure.wire()),
    };
    line(&Response {
        jsonrpc: "2.0",
        id: &id,
        reply,
    })
}
