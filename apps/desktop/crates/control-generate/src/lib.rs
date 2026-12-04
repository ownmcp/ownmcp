use schemars::schema::Schema;
use serde::Deserialize;
use serde::de::{Deserializer, MapAccess, Visitor};
use serde_json::Value;
use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;
use typify::{TypeSpace, TypeSpaceSettings};

pub const DOCUMENT: &str = include_str!("../../../../../packages/actions/control.schema.json");
pub const MODULE: &str = "crates/control/src/generated.rs";
pub const FIXTURE: &str = include_str!("../tests/fixture/sample.schema.json");
pub const FIXTURE_MODULE: &str = "crates/control-generate/tests/fixture/sample.rs";

struct Definitions(Vec<(String, Value)>);

impl<'de> Deserialize<'de> for Definitions {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Entries;
        impl<'de> Visitor<'de> for Entries {
            type Value = Definitions;
            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a map of named schemas")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Definitions, A::Error> {
                let mut entries = Vec::new();
                while let Some(entry) = map.next_entry()? {
                    entries.push(entry);
                }
                Ok(Definitions(entries))
            }
        }
        deserializer.deserialize_map(Entries)
    }
}

#[derive(Deserialize)]
struct Document {
    definitions: Definitions,
}

fn is_type_name(name: &str) -> bool {
    name != "Self"
        && name.starts_with(|first: char| first.is_ascii_uppercase())
        && !name.ends_with(|last: char| last.is_ascii_uppercase())
        && name.chars().all(|character| character.is_ascii_alphabetic())
        && !name.as_bytes().windows(2).any(|pair| pair.iter().all(u8::is_ascii_uppercase))
}

fn references<'a>(value: &'a Value, found: &mut Vec<&'a str>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| references(item, found)),
        Value::Object(members) => members.iter().for_each(|(key, member)| match (key.as_str(), member) {
            ("$ref", Value::String(target)) => found.push(target),
            _ => references(member, found),
        }),
        _ => {}
    }
}

pub fn generate(document: &str) -> Result<String, Box<dyn Error>> {
    let Document {
        definitions: Definitions(entries),
    } = serde_json::from_str(document)?;
    let mut roots: BTreeMap<String, Value> = BTreeMap::new();
    for (name, schema) in &entries {
        if roots.insert(name.clone(), schema.clone()).is_some() {
            return Err(format!("the definition {name} exists twice").into());
        }
        if !is_type_name(name) {
            return Err(format!("the definition name {name} is not capitalized words other than Self").into());
        }
    }
    let mut targets = Vec::new();
    entries.iter().for_each(|(_, schema)| references(schema, &mut targets));
    if let Some(target) = targets
        .into_iter()
        .find(|target| target.strip_prefix("#/definitions/").is_none_or(|name| !roots.contains_key(name)))
    {
        return Err(format!("the reference {target} has no target").into());
    }
    let schemas = roots
        .into_iter()
        .map(|(name, schema)| Ok((name, serde_json::from_value::<Schema>(schema)?)))
        .collect::<Result<BTreeMap<String, Schema>, serde_json::Error>>()?;
    let mut types = TypeSpace::new(&TypeSpaceSettings::default());
    types.add_ref_types(schemas)?;
    Ok(prettyplease::unparse(&syn::parse2(types.to_stream()?)?))
}
