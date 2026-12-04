use ownmcp_control_generate::{DOCUMENT, FIXTURE, generate};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::io::Write;

#[rustfmt::skip]
#[path = "fixture/sample.rs"]
mod sample;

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
fn a_name_that_rust_could_spell_differently_fails_the_generation() {
    for name in ["Setting_refused", "Owner's", "X1", "1", "ABC", "AutostartSetParamsX", "Self", "settingRefused"] {
        let document = format!(r#"{{"definitions":{{"SettingRefused":{OBJECT},"{name}":{OBJECT}}}}}"#);
        assert_eq!(
            refusal(&document),
            format!("the definition name {name} is not capitalized words other than Self"),
            "{name}"
        );
    }
}

#[test]
fn the_checked_in_fixture_module_equals_the_output_of_the_generator() {
    let committed = include_str!("fixture/sample.rs").replace("\r\n", "\n");
    assert!(
        committed == generate(FIXTURE).expect("the generator reads the fixture document"),
        "crates/control-generate/tests/fixture/sample.rs differs from the generator. Run cargo run -p ownmcp-control-generate in apps/desktop."
    );
}

fn decodes<T: DeserializeOwned>(value: Value) -> bool {
    serde_json::from_value::<T>(value).is_ok()
}

fn admits<T: DeserializeOwned>(root: &str, input: Value) -> bool {
    let document: Value = serde_json::from_str(FIXTURE).expect("the fixture document is JSON");
    let properties = &document["definitions"][root]["properties"];
    let nullable = |name: &str| {
        properties[name]["anyOf"]
            .as_array()
            .is_some_and(|options| options.contains(&json!({ "type": "null" })))
    };
    let stray_null = input
        .as_object()
        .is_some_and(|members| members.iter().any(|(name, member)| member.is_null() && !nullable(name)));
    !stray_null && decodes::<T>(input)
}

#[test]
fn sample_nullable_admits_a_null_value_and_refuses_omission() {
    let decoded: sample::SampleNullableParams = serde_json::from_value(json!({ "value": null })).expect("null decodes");
    assert_eq!(decoded.value, None);
    assert_eq!(
        [json!({ "value": null }), json!({ "value": "a" }), json!({})].map(|input| admits::<sample::SampleNullableParams>("SampleNullableParams", input)),
        [true, true, false]
    );
}

#[test]
fn sample_optional_admits_an_omitted_value_and_refuses_explicit_null() {
    let given: sample::SampleOptionalParams = serde_json::from_value(json!({ "value": "a" })).expect("a string decodes");
    assert_eq!(given.value.as_deref(), Some("a"));
    assert_eq!(
        [json!({}), json!({ "value": "a" }), json!({ "value": null }), json!({ "value": 1 })]
            .map(|input| admits::<sample::SampleOptionalParams>("SampleOptionalParams", input)),
        [true, true, false, false]
    );
    if decodes::<sample::SampleOptionalParams>(json!({ "value": null })) {
        writeln!(
            std::io::stderr(),
            "diagnostic: the generated SampleOptionalParams takes an explicit null that its Draft 7 root refuses"
        )
        .expect("stderr takes the diagnostic");
    }
}

#[test]
fn a_closed_tuple_takes_exactly_its_two_items() {
    let decoded: sample::SamplePairParams = serde_json::from_value(json!({ "pair": [true, "a"] })).expect("the pair decodes");
    assert_eq!(decoded.pair, (true, "a".to_owned()));
    for pair in [json!([true]), json!([true, "a", 1]), json!(["a", true])] {
        assert!(!decodes::<sample::SamplePairParams>(json!({ "pair": pair })), "{pair}");
    }
}

#[test]
fn a_shared_definition_becomes_one_newtype_for_both_references() {
    let decoded: sample::SampleSharedParams = serde_json::from_value(json!({ "first": true, "second": false })).expect("both references decode");
    let both: [sample::Shared; 2] = [decoded.first, decoded.second];
    assert_eq!(both.map(|shared| *shared), [true, false]);
    assert!(!decodes::<sample::SampleSharedParams>(json!({ "first": true, "second": false, "third": true })));
}

#[test]
fn a_typed_refusal_keeps_its_tags_and_reason() {
    let decoded: sample::SampleSharedCause =
        serde_json::from_value(json!([{ "_tag": "Fail", "error": { "_tag": "SettingRefused", "reason": "locked" } }])).expect("the refusal decodes");
    let [sample::SampleSharedCauseItem::Fail(sample::SampleSharedCauseItemFail::SettingRefused(reason))] = decoded.as_slice() else {
        panic!("the cause holds one refusal");
    };
    assert_eq!(reason, "locked");
    assert!(!decodes::<sample::SampleSharedCause>(
        json!([{ "_tag": "Fail", "error": { "_tag": "Oops", "reason": "locked" } }])
    ));
}
