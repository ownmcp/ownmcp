macro_rules! with_commands {
    ($apply:ident) => {
        $apply!(links, links_applied, shown, phases, phases_close, restart, rpc_open, rpc_send, rpc_close)
    };
}
