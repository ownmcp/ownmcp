use ownmcp_control::generated::{
    AccountInNeed, AccountsNeedCause, AccountsNeedParams, AccountsNeedResult, AssistantArrivedCause, AssistantArrivedParams, AssistantArrivedResult,
    AutostartSetCause, AutostartSetParams, AutostartSetResult, AutostartShowCause, AutostartShowParams, AutostartShowResult, EngineBusyCause, EngineBusyParams,
    EngineBusyResult, FolderOpenCause, FolderOpenParams, FolderOpenResult, FolderOpenResultResult,
};
use ownmcp_control::generated::{
    RegistryRefreshCause, RegistryRefreshParams, RegistryRefreshResult, RegistryShowCause, RegistryShowParams, RegistryShowResult, RegistryState,
    UpdatesSetCause, UpdatesSetParams, UpdatesSetResult, UpdatesShowCause, UpdatesShowParams, UpdatesShowResult,
};
use ownmcp_control::{Arrivals, Autostart, Folders, Needs, Registry, UpdateSetting, Work};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::io::Write;
use std::sync::mpsc::channel;

#[derive(Default)]
struct Entry {
    enabled: Cell<bool>,
    refusal: Option<String>,
    unreadable: Option<String>,
    reads: Cell<usize>,
    writes: RefCell<Vec<bool>>,
    registry: Option<RegistryState>,
    shows: Cell<usize>,
    refreshes: Cell<usize>,
    needs: RefCell<Vec<Value>>,
    arrivals: RefCell<Vec<Value>>,
    folder: Option<FolderOpenResultResult>,
    folders: RefCell<Vec<String>>,
    waiting: RefCell<Vec<FolderAnswer>>,
    work: RefCell<Vec<bool>>,
    updates: RefCell<Vec<bool>>,
}

type FolderAnswer = Box<dyn FnOnce(FolderOpenResultResult) + Send>;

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

impl Registry for Entry {
    fn state(&self) -> RegistryState {
        self.shows.set(self.shows.get() + 1);
        let state = self.registry.clone().unwrap_or(RegistryState {
            line: 1,
            running: false,
            checked_at: None,
            failure: None,
            file: None,
        });
        RegistryState {
            running: state.running || self.refreshes.get() > 0,
            ..state
        }
    }

    fn refresh(&self) {
        self.refreshes.set(self.refreshes.get() + 1);
    }
}

impl Needs for Entry {
    fn need(&self, accounts: Vec<AccountInNeed>, connected: bool) {
        self.needs.borrow_mut().push(json!({ "accounts": accounts, "connected": connected }));
    }
}

impl Arrivals for Entry {
    fn arrived(&self, assistant: AssistantArrivedParams) -> bool {
        self.arrivals.borrow_mut().push(json!(assistant));
        true
    }
}

impl Folders for Entry {
    fn open_folder(&self, folder: String, answer: FolderAnswer) {
        self.folders.borrow_mut().push(folder);
        match self.folder {
            Some(result) => answer(result),
            None => self.waiting.borrow_mut().push(answer),
        }
    }
}

impl UpdateSetting for Entry {
    fn updates(&self) -> bool {
        self.updates.borrow().last().copied().unwrap_or_else(|| self.enabled.get())
    }

    fn set_updates(&self, enabled: bool) -> Result<(), String> {
        if let Some(reason) = &self.refusal {
            return Err(reason.clone());
        }
        self.updates.borrow_mut().push(enabled);
        Ok(())
    }
}

impl Work for Entry {
    fn busy(&self, busy: bool) {
        self.work.borrow_mut().push(busy);
    }
}

impl Entry {
    fn dispatches(&self) -> usize {
        self.reads.get()
            + self.writes.borrow().len()
            + self.shows.get()
            + self.refreshes.get()
            + self.needs.borrow().len()
            + self.arrivals.borrow().len()
            + self.folders.borrow().len()
            + self.work.borrow().len()
            + self.updates.borrow().len()
    }
}

#[derive(Deserialize)]
struct Shell {
    enabled: Option<bool>,
    refused: Option<String>,
    unreadable: Option<String>,
    registry: Option<RegistryState>,
    folder: Option<FolderOpenResultResult>,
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

fn answer(input: &str, entry: &Entry) -> Option<String> {
    let (sender, late) = channel();
    let now = ownmcp_control::answer(input, entry, move |line| sender.send(line).expect("the test reads the answer"));
    now.or_else(|| late.try_recv().ok())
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
        let entry = Entry {
            folder: Some(FolderOpenResultResult::Opened),
            ..Entry::default()
        };
        let answered = reply(&request(&case.method, &case.params, json!(7)), &entry);
        let written = match (case.admitted, case.method.as_str()) {
            (true, "autostart.set") => vec![case.params["enabled"].as_bool().expect("an admitted write names enabled")],
            _ => Vec::new(),
        };
        let answered_as_recorded = if case.admitted {
            answered.get("result").is_some()
        } else {
            answered == refusal(json!(7), -32602)
        };
        assert!(answered_as_recorded, "{} {}: {answered}", case.method, case.params);
        let admitted = |methods: &[&str]| usize::from(case.admitted && methods.contains(&case.method.as_str()));
        assert_eq!(
            (
                entry.reads.get(),
                entry.writes.borrow().clone(),
                entry.shows.get(),
                entry.refreshes.get(),
                entry.needs.borrow().clone(),
                entry.arrivals.borrow().clone(),
                entry.folders.borrow().clone(),
                entry.updates.borrow().iter().map(|enabled| json!({ "enabled": enabled })).collect::<Vec<_>>(),
                entry.work.borrow().iter().map(|busy| json!({ "busy": busy })).collect::<Vec<_>>()
            ),
            (
                admitted(&["autostart.show", "autostart.set"]),
                written,
                admitted(&["registry.show", "registry.refresh"]),
                admitted(&["registry.refresh"]),
                vec![case.params.clone(); admitted(&["accounts.need"])],
                vec![case.params.clone(); admitted(&["assistant.arrived"])],
                vec![case.params["folder"].as_str().unwrap_or_default().to_owned(); admitted(&["folder.open"])],
                vec![case.params.clone(); admitted(&["updates.set"])],
                vec![case.params.clone(); admitted(&["engine.busy"])]
            ),
            "{} {}",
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
            registry: case.shell.registry,
            folder: case.shell.folder,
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

#[test]
fn a_folder_gets_its_answer_under_the_request_id_once_the_shell_has_one() {
    let entry = Entry::default();
    let (sender, late) = channel();
    let input = request("folder.open", &json!({ "folder": "/Users/a/Files" }), json!("11"));
    let now = ownmcp_control::answer(&input, &entry, move |line| sender.send(line).expect("the test reads the answer"));
    assert_eq!((now, late.try_recv().ok()), (None, None));
    let answer = entry.waiting.borrow_mut().pop().expect("the shell got the folder");
    answer(FolderOpenResultResult::Unreachable);
    let line: Value = serde_json::from_str(&late.try_recv().expect("the late answer")).expect("the answer is JSON");
    assert_eq!(line, json!({ "jsonrpc": "2.0", "id": "11", "result": { "result": "unreachable" } }));
}

fn differs<'a, T: DeserializeOwned>(root: &str, cases: impl IntoIterator<Item = (&'a Value, bool)>) -> Vec<String> {
    cases
        .into_iter()
        .filter(|(value, draft_7)| serde_json::from_value::<T>((*value).clone()).is_ok() != *draft_7)
        .map(|(value, draft_7)| format!("{root} {value}: Draft 7 {}", if draft_7 { "admits" } else { "refuses" }))
        .collect()
}

fn inputs<'a>(cases: &'a [Admission], method: &'a str) -> impl Iterator<Item = (&'a Value, bool)> {
    cases.iter().filter(move |case| case.method == method).map(|case| (&case.params, case.admitted))
}

fn results<'a>(cases: &'a [Emitted], method: &'a str) -> impl Iterator<Item = (&'a Value, bool)> {
    cases
        .iter()
        .filter(move |case| case.method == method)
        .filter_map(|case| case.result.as_ref())
        .map(|value| (value, true))
}

fn causes<'a>(cases: &'a [Emitted], method: &'a str) -> impl Iterator<Item = (&'a Value, bool)> {
    cases
        .iter()
        .filter(move |case| case.method == method)
        .filter_map(|case| case.cause.as_ref())
        .map(|value| (value, true))
}

fn each(values: &[Value], draft_7: bool) -> impl Iterator<Item = (&Value, bool)> {
    values.iter().map(move |value| (value, draft_7))
}

#[test]
fn the_generated_module_reports_where_its_raw_decode_differs_from_the_draft_7_roots() {
    let Cases {
        admission,
        replies,
        malformed,
        accepted,
    } = cases();
    let (show, set) = ("autostart.show", "autostart.set");
    let (state, refresh, need, arrived) = ("registry.show", "registry.refresh", "accounts.need", "assistant.arrived");
    let folder = "folder.open";
    let differences = [
        differs::<AutostartShowParams>("AutostartShowParams", inputs(&admission, show)),
        differs::<AutostartSetParams>("AutostartSetParams", inputs(&admission, set)),
        differs::<AutostartShowResult>("AutostartShowResult", results(&replies, show).chain(each(&malformed.result, false))),
        differs::<AutostartSetResult>("AutostartSetResult", results(&replies, set).chain(each(&malformed.result, false))),
        differs::<AutostartShowCause>(
            "AutostartShowCause",
            causes(&replies, show).chain(each(&malformed.cause, false)).chain(each(&accepted.cause, true)),
        ),
        differs::<AutostartSetCause>(
            "AutostartSetCause",
            causes(&replies, set).chain(each(&malformed.cause, false)).chain(each(&accepted.cause, true)),
        ),
        differs::<RegistryShowParams>("RegistryShowParams", inputs(&admission, state)),
        differs::<RegistryRefreshParams>("RegistryRefreshParams", inputs(&admission, refresh)),
        differs::<RegistryShowResult>("RegistryShowResult", results(&replies, state).chain(each(&malformed.result, false))),
        differs::<RegistryRefreshResult>("RegistryRefreshResult", results(&replies, refresh).chain(each(&malformed.result, false))),
        differs::<RegistryShowCause>("RegistryShowCause", each(&malformed.cause, false).chain(each(&accepted.cause, true))),
        differs::<RegistryRefreshCause>("RegistryRefreshCause", each(&malformed.cause, false).chain(each(&accepted.cause, true))),
        differs::<AccountsNeedParams>("AccountsNeedParams", inputs(&admission, need)),
        differs::<AccountsNeedResult>("AccountsNeedResult", results(&replies, need).chain(each(&malformed.result, false))),
        differs::<AccountsNeedCause>("AccountsNeedCause", each(&malformed.cause, false).chain(each(&accepted.cause, true))),
        differs::<AssistantArrivedParams>("AssistantArrivedParams", inputs(&admission, arrived)),
        differs::<AssistantArrivedResult>("AssistantArrivedResult", results(&replies, arrived).chain(each(&malformed.result, false))),
        differs::<AssistantArrivedCause>("AssistantArrivedCause", each(&malformed.cause, false).chain(each(&accepted.cause, true))),
        differs::<FolderOpenParams>("FolderOpenParams", inputs(&admission, folder)),
        differs::<FolderOpenResult>("FolderOpenResult", results(&replies, folder).chain(each(&malformed.result, false))),
        differs::<FolderOpenCause>("FolderOpenCause", each(&malformed.cause, false).chain(each(&accepted.cause, true))),
        differs::<UpdatesShowParams>("UpdatesShowParams", inputs(&admission, "updates.show")),
        differs::<UpdatesSetParams>("UpdatesSetParams", inputs(&admission, "updates.set")),
        differs::<UpdatesShowResult>("UpdatesShowResult", results(&replies, "updates.show").chain(each(&malformed.result, false))),
        differs::<UpdatesSetResult>("UpdatesSetResult", results(&replies, "updates.set").chain(each(&malformed.result, false))),
        differs::<UpdatesShowCause>("UpdatesShowCause", each(&malformed.cause, false).chain(each(&accepted.cause, true))),
        differs::<UpdatesSetCause>(
            "UpdatesSetCause",
            causes(&replies, "updates.set")
                .chain(each(&malformed.cause, false))
                .chain(each(&accepted.cause, true)),
        ),
        differs::<EngineBusyParams>("EngineBusyParams", inputs(&admission, "engine.busy")),
        differs::<EngineBusyResult>("EngineBusyResult", results(&replies, "engine.busy").chain(each(&malformed.result, false))),
        differs::<EngineBusyCause>("EngineBusyCause", each(&malformed.cause, false).chain(each(&accepted.cause, true))),
    ]
    .concat();
    let mut diagnostic = std::io::stderr().lock();
    for difference in &differences {
        writeln!(diagnostic, "diagnostic: {difference}").expect("stderr takes the diagnostic");
    }
    writeln!(diagnostic, "diagnostic: {} raw decode differences", differences.len()).expect("stderr takes the diagnostic");
}
