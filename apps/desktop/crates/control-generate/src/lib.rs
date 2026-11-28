use schemars::schema::Schema;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::error::Error;
use typify::{TypeSpace, TypeSpaceSettings};

pub const DOCUMENT: &str = include_str!("../../../../../packages/actions/control.openrpc.json");
pub const CAUSES: &str = include_str!("../../../../../packages/actions/control.causes.json");
pub const MODULE: &str = "crates/control/src/generated.rs";

fn type_name(method: &str) -> String {
    method
        .split('.')
        .map(|word| {
            let mut letters = word.chars();
            letters
                .next()
                .map(|first| first.to_ascii_uppercase().to_string() + letters.as_str())
                .unwrap_or_default()
        })
        .collect()
}

fn text<'a>(value: &'a Value, field: &str) -> Result<&'a str, Box<dyn Error>> {
    value[field].as_str().ok_or_else(|| format!("the field {field} is no string").into())
}

pub fn generate(document: &str, causes: &str) -> Result<String, Box<dyn Error>> {
    let document: Value = serde_json::from_str(document)?;
    let causes: Value = serde_json::from_str(causes)?;
    let mut roots: BTreeMap<String, Schema> = serde_json::from_value(causes["definitions"].clone())?;
    if document["components"]["schemas"].as_object().is_some_and(|schemas| !schemas.is_empty()) {
        return Err("the document holds shared schemas, which the generator does not read".into());
    }
    let methods = document["methods"].as_array().ok_or("the document holds no methods")?;
    let none = json!({ "type": "null" });
    for method in methods {
        let name = type_name(text(method, "name")?);
        let params = match method.get("x-effect-params-schema") {
            Some(schema) => schema,
            None if method["params"] == json!([]) => &none,
            None => return Err(format!("{name} has parameters without their full schema").into()),
        };
        for (suffix, schema) in [("Params", params), ("Result", &method["result"]["schema"])] {
            let key = format!("{name}{suffix}");
            if roots.insert(key.clone(), serde_json::from_value(schema.clone())?).is_some() {
                return Err(format!("the definition {key} exists twice").into());
            }
        }
    }
    let mut types = TypeSpace::new(&TypeSpaceSettings::default());
    types.add_ref_types(roots)?;
    Ok(prettyplease::unparse(&syn::parse2(types.to_stream()?)?))
}
