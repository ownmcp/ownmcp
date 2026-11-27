use ownmcp_control::{Autostart, answer};
use std::cell::{Cell, RefCell};

#[derive(Default)]
struct Entry {
    enabled: Cell<bool>,
    refusal: Option<&'static str>,
    writes: RefCell<Vec<bool>>,
}

impl Autostart for Entry {
    fn enabled(&self) -> Result<bool, String> {
        self.refusal.map_or(Ok(self.enabled.get()), |reason| Err(reason.into()))
    }

    fn set(&self, enabled: bool) -> Result<(), String> {
        if let Some(reason) = self.refusal {
            return Err(reason.into());
        }
        self.writes.borrow_mut().push(enabled);
        self.enabled.set(enabled);
        Ok(())
    }
}

fn refusing() -> Entry {
    Entry {
        refusal: Some("locked"),
        ..Entry::default()
    }
}

#[test]
fn a_refusal_is_the_frame_that_the_engine_decodes_as_a_typed_failure() {
    let reply = answer(r#"{"jsonrpc":"2.0","method":"autostart.show","params":null,"id":0}"#, &refusing());
    assert_eq!(
        reply.as_deref(),
        Some(
            r#"{"jsonrpc":"2.0","id":0,"error":{"_tag":"Cause","code":0,"message":"[{\"_tag\":\"Fail\",\"error\":{\"_tag\":\"SettingRefused\",\"reason\":\"locked\"}}]","data":[{"_tag":"Fail","error":{"_tag":"SettingRefused","reason":"locked"}}]}}"#
        )
    );
}

#[test]
fn a_refused_write_leaves_the_setting_unchanged() {
    let entry = refusing();
    let reply = answer(r#"{"jsonrpc":"2.0","method":"autostart.set","params":{"enabled":true},"id":"4"}"#, &entry);
    assert!(reply.is_some_and(|reply| reply.starts_with(r#"{"jsonrpc":"2.0","id":"4","error":{"_tag":"Cause""#)));
    assert!(!entry.enabled.get());
}

#[test]
fn show_takes_null_parameters_and_answers_under_the_request_id() {
    let entry = Entry::default();
    entry.enabled.set(true);
    let reply = answer(
        r#"{"jsonrpc":"2.0","method":"autostart.show","params":null,"id":"9","traceId":"t","spanId":"s","sampled":true}"#,
        &entry,
    );
    assert_eq!(reply.as_deref(), Some(r#"{"jsonrpc":"2.0","id":"9","result":{"enabled":true}}"#));
}

#[test]
fn show_as_the_engine_sends_it_without_parameters_gets_the_setting() {
    let entry = Entry::default();
    let reply = answer(
        r#"{"jsonrpc":"2.0","method":"autostart.show","id":0,"traceId":"e028aca97a74ad4340ccd34c20cb35ee","spanId":"92ff5654f8ad0fb7","sampled":true}"#,
        &entry,
    );
    assert_eq!(reply.as_deref(), Some(r#"{"jsonrpc":"2.0","id":0,"result":{"enabled":false}}"#));
}

#[test]
fn set_applies_once_and_returns_the_setting_that_holds() {
    let entry = Entry::default();
    let reply = answer(r#"{"jsonrpc":"2.0","method":"autostart.set","params":{"enabled":true},"id":1}"#, &entry);
    assert_eq!(reply.as_deref(), Some(r#"{"jsonrpc":"2.0","id":1,"result":{"enabled":true}}"#));
    assert_eq!(*entry.writes.borrow(), vec![true]);
}

#[test]
fn parameters_outside_the_schema_apply_nothing() {
    let entry = Entry::default();
    for params in [r#"{"enabled":true,"extra":1}"#, r#"{"enabled":"yes"}"#, "{}", "[true]"] {
        let reply = answer(&format!(r#"{{"jsonrpc":"2.0","method":"autostart.set","params":{params},"id":2}}"#), &entry);
        assert_eq!(
            reply.as_deref(),
            Some(r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"Invalid params"}}"#),
            "{params}"
        );
    }
    assert!(entry.writes.borrow().is_empty());
}

#[test]
fn an_unknown_method_is_refused_under_its_id() {
    let reply = answer(r#"{"jsonrpc":"2.0","method":"autostart.toggle","params":null,"id":5}"#, &Entry::default());
    assert_eq!(
        reply.as_deref(),
        Some(r#"{"jsonrpc":"2.0","id":5,"error":{"code":-32601,"message":"Method not found"}}"#)
    );
}

#[test]
fn a_ping_of_the_caller_gets_a_pong_and_other_control_messages_get_nothing() {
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
    assert!(entry.writes.borrow().is_empty());
}

#[test]
fn a_line_that_is_no_json_gets_the_parse_error() {
    assert_eq!(
        answer("autostart", &Entry::default()).as_deref(),
        Some(r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}"#)
    );
}

struct WrittenButUnreadable(RefCell<Vec<bool>>);

impl Autostart for WrittenButUnreadable {
    fn enabled(&self) -> Result<bool, String> {
        Err("unreadable".into())
    }

    fn set(&self, enabled: bool) -> Result<(), String> {
        self.0.borrow_mut().push(enabled);
        Ok(())
    }
}

#[test]
fn a_write_that_succeeded_and_cannot_be_read_back_is_no_refusal() {
    let entry = WrittenButUnreadable(RefCell::default());
    let reply = answer(r#"{"jsonrpc":"2.0","method":"autostart.set","params":{"enabled":true},"id":"5"}"#, &entry);
    assert_eq!(
        (entry.0.borrow().clone(), reply.as_deref()),
        (
            vec![true],
            Some(
                r#"{"jsonrpc":"2.0","id":"5","error":{"_tag":"Cause","code":0,"message":"[{\"_tag\":\"Die\",\"defect\":\"unreadable\"}]","data":[{"_tag":"Die","defect":"unreadable"}]}}"#
            )
        )
    );
}
