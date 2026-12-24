use atk::ffi::{AtkSocket, AtkSocketClass, atk_socket_get_type};
use atk::glib::gobject_ffi::g_type_class_ref;
use atk::prelude::AtkPlugExt;
use std::ffi::c_char;
use std::sync::OnceLock;

type Embed = unsafe extern "C" fn(*mut AtkSocket, *const c_char);

static EMBED: OnceLock<Embed> = OnceLock::new();

unsafe extern "C" fn embed_while_on_the_bus(socket: *mut AtkSocket, page: *const c_char) {
    if let Some(embed) = EMBED.get()
        && atk::Plug::new().id().is_some()
    {
        unsafe { embed(socket, page) }
    }
}

pub fn guard_the_bridge() {
    let class = unsafe { &mut *g_type_class_ref(atk_socket_get_type()).cast::<AtkSocketClass>() };
    if let Some(embed) = class.embed {
        EMBED.get_or_init(|| embed);
        class.embed = Some(embed_while_on_the_bus);
    }
}
