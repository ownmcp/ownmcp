use ownmcp_control_generate::{CAUSES, DOCUMENT, generate};

#[test]
fn the_checked_in_module_equals_the_output_of_the_generator() {
    let committed = include_str!("../../control/src/generated.rs").replace("\r\n", "\n");
    assert!(
        committed == generate(DOCUMENT, CAUSES).expect("the generator reads both documents"),
        "crates/control/src/generated.rs differs from the generator. Run cargo run -p ownmcp-control-generate in apps/desktop."
    );
}
