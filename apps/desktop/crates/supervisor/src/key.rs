use std::fmt::{Debug, Formatter, Result};

#[derive(Clone, PartialEq, Eq)]
pub struct Key(String);

impl Key {
    pub fn random() -> Option<Key> {
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).ok()?;
        Some(Key(bytes.map(|byte| format!("{byte:02x}")).concat()))
    }

    pub fn reveal(&self) -> &str {
        &self.0
    }
}

impl Debug for Key {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> Result {
        formatter.write_str("Key")
    }
}
