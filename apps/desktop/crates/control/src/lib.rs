#[rustfmt::skip]
pub mod generated;
mod handler;

pub use handler::{Autostart, Registry, Shell, answer};
