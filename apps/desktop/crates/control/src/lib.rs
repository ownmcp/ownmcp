#[rustfmt::skip]
pub mod generated;
mod handler;

pub use handler::{Arrivals, Autostart, Needs, Registry, Shell, answer};
