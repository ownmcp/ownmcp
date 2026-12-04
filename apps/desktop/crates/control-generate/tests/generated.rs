use ownmcp_control_generate::{DOCUMENT, generate};

#[test]
fn the_checked_in_module_equals_the_output_of_the_generator() {
    let committed = include_str!("../../control/src/generated.rs").replace("\r\n", "\n");
    assert!(
        committed == generate(DOCUMENT).expect("the generator reads the control document"),
        "crates/control/src/generated.rs differs from the generator. Run cargo run -p ownmcp-control-generate in apps/desktop."
    );
}

fn refusal(document: &str) -> String {
    generate(document).err().map(|error| error.to_string()).unwrap_or_default()
}

const OBJECT: &str = r#"{"type":"object","properties":{"enabled":{"type":"boolean"}},"required":["enabled"],"additionalProperties":false}"#;

#[test]
fn a_reference_without_its_target_fails_the_generation() {
    let document = format!(r##"{{"definitions":{{"AutostartSetParams":{{"$ref":"#/definitions/Missing"}},"AutostartSetResult":{OBJECT}}}}}"##);
    assert_eq!(refusal(&document), "the reference #/definitions/Missing has no target");
}

#[test]
fn a_root_name_that_exists_twice_fails_the_generation() {
    let document = format!(r#"{{"definitions":{{"AutostartSetParams":{OBJECT},"AutostartSetParams":{OBJECT}}}}}"#);
    assert_eq!(refusal(&document), "the definition AutostartSetParams exists twice");
}

#[test]
fn two_names_that_are_one_rust_identifier_fail_the_generation() {
    let document = format!(r#"{{"definitions":{{"SettingRefused":{OBJECT},"Setting_refused":{OBJECT}}}}}"#);
    assert_eq!(
        refusal(&document),
        "the definitions SettingRefused and Setting_refused are both SettingRefused in Rust"
    );
}

#[test]
fn the_same_roots_without_a_fault_generate() {
    let document = format!(r##"{{"definitions":{{"Autostart":{OBJECT},"AutostartSetParams":{{"$ref":"#/definitions/Autostart"}}}}}}"##);
    assert!(generate(&document).is_ok());
}
