#[cfg(target_os = "macos")]
mod macos {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use std::sync::Mutex;

    const USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP: u64 = 0x00FF_FFFF & !(1 << 20);

    struct Token(Retained<AnyObject>);

    unsafe impl Send for Token {}

    #[derive(Default)]
    pub struct Activity(Mutex<Option<Token>>);

    impl Activity {
        pub fn hold(&self, held: bool) {
            let mut token = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            match (held, token.take()) {
                (true, None) => {
                    let begun: Retained<AnyObject> = unsafe {
                        let info: Retained<AnyObject> = msg_send![class!(NSProcessInfo), processInfo];
                        let reason: Retained<AnyObject> = msg_send![class!(NSString), stringWithUTF8String: c"OwnMCP runs in the menu bar".as_ptr()];
                        msg_send![&*info, beginActivityWithOptions: USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP, reason: &*reason]
                    };
                    *token = Some(Token(begun));
                }
                (false, Some(Token(begun))) => unsafe {
                    let info: Retained<AnyObject> = msg_send![class!(NSProcessInfo), processInfo];
                    let _: () = msg_send![&*info, endActivity: &*begun];
                },
                (_, kept) => *token = kept,
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod other {
    #[derive(Default)]
    pub struct Activity(());

    impl Activity {
        pub fn hold(&self, _held: bool) {}
    }
}

#[cfg(target_os = "macos")]
pub use macos::Activity;
#[cfg(not(target_os = "macos"))]
pub use other::Activity;
