#[rustfmt::skip]
pub mod generated;
mod handler;

pub use handler::{Autostart, Needs, Registry, Shell, answer};
