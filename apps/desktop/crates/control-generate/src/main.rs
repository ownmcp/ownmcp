use ownmcp_control_generate::{DOCUMENT, FIXTURE, FIXTURE_MODULE, MODULE, generate};
use std::path::Path;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    std::fs::write(workspace.join(MODULE), generate(DOCUMENT)?)?;
    std::fs::write(workspace.join(FIXTURE_MODULE), generate(FIXTURE)?)?;
    Ok(())
}
