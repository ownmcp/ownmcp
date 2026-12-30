#[rustfmt::skip]
pub mod generated;
mod handler;

pub use handler::{Arrivals, Autostart, Folders, Needs, Registry, Shell, UpdateSetting, Work, answer};
