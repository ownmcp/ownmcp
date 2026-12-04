use schemars::schema::Schema;
use serde::Deserialize;
use serde::de::{Deserializer, MapAccess, Visitor};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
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

fn words(name: &str) -> Vec<String> {
    let characters: Vec<char> = name.chars().collect();
    let mut words: Vec<String> = Vec::new();
    let mut current = String::new();
    for (index, &character) in characters.iter().enumerate() {
        if !character.is_ascii_alphanumeric() {
            words.extend((!current.is_empty()).then(|| std::mem::take(&mut current)));
            continue;
        }
        let previous = index.checked_sub(1).map(|at| characters[at]);
        let next = characters.get(index + 1).copied();
        let boundary = match previous {
            Some(previous) if character.is_ascii_uppercase() => {
                previous.is_ascii_lowercase()
                    || previous.is_ascii_digit()
                    || (previous.is_ascii_uppercase() && next.is_some_and(|next| next.is_ascii_lowercase()))
            }
            Some(previous) if character.is_ascii_digit() => !previous.is_ascii_digit(),
            Some(previous) => previous.is_ascii_digit(),
            None => false,
        };
        if boundary {
            words.extend((!current.is_empty()).then(|| std::mem::take(&mut current)));
        }
        current.push(character);
    }
    words.extend((!current.is_empty()).then_some(current));
    words
}

pub fn rust_identifier(name: &str) -> String {
    words(name)
        .iter()
        .map(|word| {
            let lower = word.to_ascii_lowercase();
            let mut letters = lower.chars();
            letters
                .next()
                .map(|first| first.to_ascii_uppercase().to_string() + letters.as_str())
                .unwrap_or_default()
        })
        .collect()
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
    let mut identifiers: HashMap<String, &str> = HashMap::new();
    let mut roots: BTreeMap<String, Value> = BTreeMap::new();
    for (name, schema) in &entries {
        if roots.insert(name.clone(), schema.clone()).is_some() {
            return Err(format!("the definition {name} exists twice").into());
        }
        let identifier = rust_identifier(name);
        if let Some(other) = identifiers.insert(identifier.clone(), name) {
            return Err(format!("the definitions {other} and {name} are both {identifier} in Rust").into());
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
