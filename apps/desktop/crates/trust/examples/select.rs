use ownmcp_trust::{Download, Repository, Request, Store, key, select};
use semver::Version;
use std::error::Error;
use std::time::Duration;
use std::{env, fs};
use tough::HttpTransportBuilder;
use url::Url;

const USAGE: &str = "Usage: select <trust store folder> <root.json> <address that ends with /> [<system> <arch> <kind> <version> <file>]";

fn main() -> Result<(), Box<dyn Error>> {
    let arguments: Vec<String> = env::args().skip(1).collect();
    let [store, root, address, package @ ..] = arguments.as_slice() else {
        return Err(USAGE.into());
    };
    let base = Url::parse(address)?;
    let repository = Repository {
        metadata: base.join("metadata/")?,
        targets: base.join("targets/")?,
    };
    let http = || {
        HttpTransportBuilder::new()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(900))
            .build()
    };
    let request = match package {
        [] => None,
        [system, arch, kind, version, file] => Some(Request {
            channel: "stable".into(),
            system: system.clone(),
            arch: arch.clone(),
            kind: kind.clone(),
            version: Version::parse(version)?,
            file: file.clone(),
            installed: Version::new(0, 0, 0),
        }),
        _ => return Err(USAGE.into()),
    };
    let shipped = fs::read(root)?;
    let store = Store::new(store);
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
        let authorized = key(&store, &shipped, http(), &repository).await?;
        let Some(request) = request else {
            println!("{}", authorized.key_id);
            return Ok(());
        };
        let selected = select(&store, &shipped, http(), &repository, &request, &authorized, Download::Always).await?;
        let staged = selected.staged.ok_or("the package was not downloaded")?;
        println!("{} {}", staged.sha256, staged.length);
        Ok(fs::remove_file(&staged.path)?)
    })
}
