use ownmcp_trust::{Document, Repository, Store, Wanted, document};
use std::error::Error;
use std::time::Duration;
use std::{env, fs};
use tough::{DefaultTransport, HttpTransportBuilder};
use url::Url;

const USAGE: &str = "Usage: check <trust store folder> <root.json> <repository URL that ends with /> <target> <most bytes>";

fn main() -> Result<(), Box<dyn Error>> {
    let arguments: Vec<String> = env::args().skip(1).collect();
    let [store, root, repository, name, most] = arguments.as_slice() else {
        return Err(USAGE.into());
    };
    let base = Url::parse(repository)?;
    let repository = Repository {
        metadata: base.join("metadata/")?,
        targets: base.join("targets/")?,
    };
    let http = HttpTransportBuilder::new()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .tries(2);
    let wanted = Wanted {
        name,
        most: most.parse()?,
        known: None,
    };
    let shipped = fs::read(root)?;
    let store = Store::new(store);
    let read = tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(document(
        &store,
        &shipped,
        DefaultTransport::new_with_http_settings(http),
        &repository,
        wanted,
    ))?;
    match read {
        Document::New { bytes, sha256 } => println!("{sha256} {}", bytes.len()),
        Document::Unchanged => println!("unchanged"),
    }
    Ok(())
}
