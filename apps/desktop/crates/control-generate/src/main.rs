use ownmcp_control_generate::{CAUSES, DOCUMENT, MODULE, generate};
use std::path::Path;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    std::fs::write(workspace.join(MODULE), generate(DOCUMENT, CAUSES)?)?;
    Ok(())
}
