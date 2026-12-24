use aws_lc_rs::signature::{ECDSA_P256_SHA256_ASN1, ParsedPublicKey};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use std::collections::{HashMap, HashSet};
use tough::schema::decoded::{Decoded, Hex};
use tough::schema::key::Key;
use tough::schema::{Delegations, Root, Signed, Targets};

use crate::{Error, hex};

const ED25519_KEY: usize = 32;
const P256_POINT: usize = 65;
const UNCOMPRESSED: u8 = 4;

type Forms<'a> = HashMap<&'a Decoded<Hex>, &'a [u8]>;

fn only_form(key: &Key) -> Option<&[u8]> {
    match key {
        Key::Ed25519 { keyval, .. } => {
            let public: &[u8] = keyval.public.as_ref();
            (public.len() == ED25519_KEY).then_some(public)
        }
        Key::Ecdsa { keyval, .. } | Key::EcdsaOld { keyval, .. } => {
            let point: &[u8] = keyval.public.as_ref();
            let plain = point.len() == P256_POINT && point[0] == UNCOMPRESSED;
            (plain && ParsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, point).is_ok()).then_some(point)
        }
        Key::Rsa { .. } => None,
    }
}

fn forms(keys: &HashMap<Decoded<Hex>, Key>) -> Result<Forms<'_>, Error> {
    keys.iter()
        .map(|(keyid, key)| {
            let form = only_form(key).ok_or_else(|| Error::KeyForm { keyid: hex(keyid) })?;
            Ok((keyid, form))
        })
        .collect()
}

fn distinct(forms: &Forms<'_>, keyids: &[Decoded<Hex>], role: &str) -> Result<(), Error> {
    let mut seen = HashSet::new();
    for form in keyids.iter().filter_map(|keyid| forms.get(keyid)) {
        if !seen.insert(form) {
            return Err(Error::DuplicateKey { role: role.to_owned() });
        }
    }
    Ok(())
}

pub(crate) fn distinct_root(bytes: &[u8]) -> Result<(), Error> {
    let root: Signed<Root> = serde_json::from_slice(bytes).map_err(Error::Corrupt)?;
    let forms = forms(&root.signed.keys)?;
    for (role, keys) in &root.signed.roles {
        distinct(&forms, &keys.keyids, &format!("{role:?}"))?;
    }
    Ok(())
}

pub(crate) fn distinct_delegations(targets: &Targets) -> Result<(), Error> {
    let Some(Delegations { keys, roles }) = &targets.delegations else {
        return Ok(());
    };
    let forms = forms(keys)?;
    for role in roles {
        distinct(&forms, &role.keyids, &role.name)?;
        if let Some(delegated) = &role.targets {
            distinct_delegations(&delegated.signed)?;
        }
    }
    Ok(())
}

pub(crate) fn minisign_key_id(text: &str) -> Result<String, Error> {
    let line = text.lines().nth(1).ok_or(Error::MalformedKey("the key file has no key line"))?;
    let raw = STANDARD.decode(line.trim()).map_err(|_| Error::MalformedKey("the key line is not base64"))?;
    match raw.as_slice() {
        [b'E', b'd', rest @ ..] if rest.len() == 40 => Ok(rest[..8].iter().rev().map(|byte| format!("{byte:02X}")).collect()),
        _ => Err(Error::MalformedKey("the key line holds no Ed25519 minisign key")),
    }
}
