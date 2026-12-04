use ownmcp_control::generated::{AutostartSetCause, AutostartSetResult, AutostartShowCause, AutostartShowResult};
use ownmcp_control::{Autostart, answer};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};

#[derive(Default)]
struct Entry {
    enabled: Cell<bool>,
    refusal: Option<String>,
    unreadable: Option<String>,
    reads: Cell<usize>,
    writes: RefCell<Vec<bool>>,
}

impl Autostart for Entry {
    fn enabled(&self) -> Result<bool, String> {
        self.reads.set(self.reads.get() + 1);
        match (&self.refusal, &self.unreadable) {
            (Some(reason), _) | (None, Some(reason)) => Err(reason.clone()),
            (None, None) => Ok(self.enabled.get()),
        }
    }

    fn set(&self, enabled: bool) -> Result<(), String> {
        if let Some(reason) = &self.refusal {
            return Err(reason.clone());
        }
        self.writes.borrow_mut().push(enabled);
        self.enabled.set(enabled);
        Ok(())
    }
}

impl Entry {
    fn dispatches(&self) -> usize {
        self.reads.get() + self.writes.borrow().len()
    }
}

#[derive(Deserialize)]
struct Shell {
    enabled: Option<bool>,
    refused: Option<String>,
    unreadable: Option<String>,
}

#[derive(Deserialize)]
struct Admission {
    method: String,
    params: Value,
    admitted: bool,
}

#[derive(Deserialize)]
struct Emitted {
    method: String,
    params: Value,
    shell: Shell,
    result: Option<Value>,
    cause: Option<Value>,
}

#[derive(Deserialize)]
struct Malformed {
    result: Vec<Value>,
    cause: Vec<Value>,
}

#[derive(Deserialize)]
struct Accepted {
    cause: Vec<Value>,
}

#[derive(Deserialize)]
struct Cases {
    admission: Vec<Admission>,
    replies: Vec<Emitted>,
    malformed: Malformed,
    accepted: Accepted,
}

fn cases() -> Cases {
    serde_json::from_str(include_str!("../../../../../packages/actions/control.cases.json")).expect("control.cases.json holds the cases")
}

fn reply(input: &str, entry: &Entry) -> Value {
    serde_json::from_str(&answer(input, entry).expect("the shell answers")).expect("the reply is JSON")
}

fn request(method: &str, params: &Value, id: Value) -> String {
    json!({ "jsonrpc": "2.0", "method": method, "params": params, "id": id }).to_string()
}

fn refusal(id: Value, code: i32) -> Value {
    let message = match code {
        -32700 => "Parse error",
        -32600 => "Invalid Request",
        -32602 => "Invalid params",
        _ => "Method not found",
    };
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

#[test]
fn the_shell_dispatches_exactly_the_parameters_that_its_draft_7_roots_admit() {
    for case in cases().admission {
        let entry = Entry::default();
        let answered = reply(&request(&case.method, &case.params, json!(7)), &entry);
        let admitted = answered.get("result").is_some() && entry.dispatches() > 0;
        let refused = answered == refusal(json!(7), -32602) && entry.dispatches() == 0;
        assert!(
            admitted == case.admitted && refused != case.admitted,
            "{} {}: {answered}",
            case.method,
            case.params
        );
    }
}

#[test]
fn the_shell_emits_the_recorded_result_or_cause_under_the_request_id() {
    for case in cases().replies {
        let entry = Entry {
            enabled: Cell::new(case.shell.enabled.unwrap_or_default()),
            refusal: case.shell.refused,
            unreadable: case.shell.unreadable,
            ..Entry::default()
        };
        let expected = match (case.result, case.cause) {
            (Some(result), None) => json!({ "jsonrpc": "2.0", "id": "r", "result": result }),
            (None, Some(cause)) => {
                json!({ "jsonrpc": "2.0", "id": "r", "error": { "_tag": "Cause", "code": 0, "message": "The shell refused the call.", "data": cause } })
            }
            _ => panic!("a reply case names either a result or a cause"),
        };
        assert_eq!(reply(&request(&case.method, &case.params, json!("r")), &entry), expected, "{}", case.method);
    }
}

#[test]
fn repeated_omitted_and_positional_parameters_get_invalid_params_before_any_dispatch() {
    let entry = Entry::default();
    for input in [
        r#"{"jsonrpc":"2.0","method":"autostart.set","params":{"enabled":true,"enabled":false},"id":3}"#,
        r#"{"jsonrpc":"2.0","method":"autostart.set","params":{"enabled":true},"params":{"enabled":false},"id":3}"#,
        r#"{"jsonrpc":"2.0","method":"autostart.set","id":3}"#,
        r#"{"jsonrpc":"2.0","method":"autostart.set","params":[true],"id":3}"#,
        r#"{"jsonrpc":"2.0","method":"autostart.show","id":3}"#,
        r#"{"jsonrpc":"2.0","method":"autostart.show","params":[],"id":3}"#,
        r#"{"jsonrpc":"2.0","method":"autostart.set","params":{"enabled":1e400},"id":3}"#,
    ] {
        assert_eq!(reply(input, &entry), refusal(json!(3), -32602), "{input}");
    }
    assert_eq!(entry.dispatches(), 0);
}

#[test]
fn the_reply_keeps_a_string_or_an_integer_id_exactly() {
    let entry = Entry::default();
    for id in [json!("18446744073709551615"), json!(0), json!(18446744073709551615u64), json!(-1)] {
        let answered = reply(&request("autostart.show", &json!({}), id.clone()), &entry);
        assert_eq!(answered, json!({ "jsonrpc": "2.0", "id": id, "result": { "enabled": false } }));
    }
}

#[test]
fn a_frame_outside_the_envelope_gets_invalid_request_and_no_dispatch() {
    let entry = Entry::default();
    for (input, id) in [
        (r#"{"jsonrpc":"1.0","method":"autostart.show","params":{},"id":4}"#, json!(4)),
        (r#"{"method":"autostart.show","params":{},"id":"4"}"#, json!("4")),
        (r#"{"jsonrpc":"2.0","method":7,"params":{},"id":4}"#, json!(4)),
        (r#"{"jsonrpc":"2.0","method":"autostart.show","params":{},"id":4,"extra":true}"#, json!(4)),
        (r#"{"jsonrpc":"2.0","method":"autostart.show","params":{},"id":null}"#, Value::Null),
        (r#"{"jsonrpc":"2.0","method":"autostart.show","params":{},"id":1.5}"#, Value::Null),
        (r#"{"jsonrpc":"2.0","method":"autostart.show","params":{},"id":{"n":1}}"#, Value::Null),
        (r#"{"jsonrpc":"1.0","method":"autostart.show","params":{}}"#, Value::Null),
        (
            r#"{"jsonrpc":"2.0","method":"autostart.show","method":"autostart.set","params":{},"id":4}"#,
            json!(4),
        ),
        (r#"{"jsonrpc":"2.0","method":"autostart.show","params":{},"id":4,"id":5}"#, Value::Null),
        (r#"[{"jsonrpc":"2.0","method":"autostart.show","params":{},"id":4}]"#, Value::Null),
        ("4", Value::Null),
    ] {
        assert_eq!(reply(input, &entry), refusal(id, -32600), "{input}");
    }
    assert_eq!(entry.dispatches(), 0);
}

#[test]
fn a_line_that_is_no_json_gets_the_parse_error() {
    assert_eq!(reply("autostart", &Entry::default()), refusal(Value::Null, -32700));
}

#[test]
fn trace_fields_of_the_engine_pass_and_the_request_id_stays() {
    let entry = Entry::default();
    let input = r#"{"jsonrpc":"2.0","method":"autostart.show","params":{},"id":"9","headers":[["a","b"]],"traceId":"e028aca97a74ad4340ccd34c20cb35ee","spanId":"92ff5654f8ad0fb7","sampled":true}"#;
    assert_eq!(reply(input, &entry), json!({ "jsonrpc": "2.0", "id": "9", "result": { "enabled": false } }));
}

#[test]
fn an_unknown_method_is_refused_under_its_id() {
    assert_eq!(
        reply(&request("autostart.toggle", &json!({}), json!(5)), &Entry::default()),
        refusal(json!(5), -32601)
    );
}

#[test]
fn a_ping_of_the_caller_gets_a_pong_and_other_notifications_get_nothing() {
    let entry = Entry::default();
    assert_eq!(
        answer(r#"{"jsonrpc":"2.0","method":"@effect/rpc/Ping"}"#, &entry).as_deref(),
        Some(r#"{"jsonrpc":"2.0","method":"@effect/rpc/Pong"}"#)
    );
    assert_eq!(
        answer(r#"{"jsonrpc":"2.0","method":"@effect/rpc/Interrupt","params":{"requestId":"1"}}"#, &entry),
        None
    );
    assert_eq!(answer(r#"{"jsonrpc":"2.0","method":"autostart.set","params":{"enabled":true}}"#, &entry), None);
    assert_eq!(entry.dispatches(), 0);
}

#[test]
fn a_write_applies_once_and_returns_the_setting_that_holds() {
    let entry = Entry::default();
    let answered = reply(&request("autostart.set", &json!({ "enabled": true }), json!(1)), &entry);
    assert_eq!(answered, json!({ "jsonrpc": "2.0", "id": 1, "result": { "enabled": true } }));
    assert_eq!(*entry.writes.borrow(), vec![true]);
}

fn differs<T: DeserializeOwned>(root: &str, values: &[Value], draft_7: bool) -> Vec<String> {
    values
        .iter()
        .filter(|value| serde_json::from_value::<T>((*value).clone()).is_ok() != draft_7)
        .map(|value| format!("{root} {value}: Draft 7 {}", if draft_7 { "admits" } else { "refuses" }))
        .collect()
}

#[test]
fn the_generated_module_reports_where_its_raw_decode_differs_from_the_draft_7_roots() {
    let Cases { malformed, accepted, .. } = cases();
    let differences = [
        differs::<AutostartShowResult>("AutostartShowResult", &malformed.result, false),
        differs::<AutostartSetResult>("AutostartSetResult", &malformed.result, false),
        differs::<AutostartShowCause>("AutostartShowCause", &malformed.cause, false),
        differs::<AutostartSetCause>("AutostartSetCause", &malformed.cause, false),
        differs::<AutostartShowCause>("AutostartShowCause", &accepted.cause, true),
        differs::<AutostartSetCause>("AutostartSetCause", &accepted.cause, true),
    ]
    .concat();
    for difference in &differences {
        eprintln!("diagnostic: {difference}");
    }
    eprintln!("diagnostic: {} raw decode differences", differences.len());
}
