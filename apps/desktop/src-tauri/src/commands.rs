macro_rules! with_commands {
    ($apply:ident) => {
        $apply!(
            links,
            links_applied,
            shown,
            device_name,
            phases,
            phases_close,
            restart,
            rpc_open,
            rpc_send,
            rpc_close,
            engine_front,
            claude_open,
            claude_show,
            update_check,
            update_apply
        )
    };
}
