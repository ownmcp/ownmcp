use std::cell::RefCell;

pub trait Power {
    type Token;
    fn begin(&self) -> Self::Token;
    fn end(&self, token: Self::Token);
}

pub trait Surface {
    fn present(&self, visible: bool);
    fn visible(&self) -> Option<bool>;
}

pub struct Activity<P: Power> {
    power: P,
    token: Option<P::Token>,
}

impl<P: Power> Activity<P> {
    pub fn new(power: P) -> Self {
        Self { power, token: None }
    }

    pub fn turn(&mut self, surface: &impl Surface, visible: bool) -> Option<bool> {
        surface.present(visible);
        let seen = surface.visible();
        match (seen, self.token.take()) {
            (Some(false), None) => self.token = Some(self.power.begin()),
            (Some(true), Some(token)) => self.power.end(token),
            (_, kept) => self.token = kept,
        }
        seen
    }
}

#[cfg(target_os = "macos")]
mod process {
    use objc2::MainThreadMarker;
    use objc2::rc::Retained;
    use objc2::runtime::{NSObjectProtocol, ProtocolObject};
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, ns_string};

    pub struct Process {
        _main: MainThreadMarker,
    }

    impl Process {
        pub fn on_main_thread() -> Self {
            Self {
                _main: MainThreadMarker::new().expect("the activity belongs to the main thread"),
            }
        }
    }

    impl super::Power for Process {
        type Token = Retained<ProtocolObject<dyn NSObjectProtocol>>;

        fn begin(&self) -> Self::Token {
            NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                ns_string!("OwnMCP runs in the menu bar"),
            )
        }

        fn end(&self, token: Self::Token) {
            unsafe { NSProcessInfo::processInfo().endActivity(&token) }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod process {
    pub struct Process;

    impl Process {
        pub fn on_main_thread() -> Self {
            Self
        }
    }

    impl super::Power for Process {
        type Token = ();

        fn begin(&self) -> Self::Token {}

        fn end(&self, (): Self::Token) {}
    }
}

thread_local! {
    static MAIN: RefCell<Activity<process::Process>> = RefCell::new(Activity::new(process::Process::on_main_thread()));
}

pub fn turn_on_main_thread(surface: &impl Surface, visible: bool) -> Option<bool> {
    MAIN.with_borrow_mut(|activity| activity.turn(surface, visible))
}

#[cfg(test)]
mod tests {
    use super::{Activity, Power, Surface};
    use std::cell::{Cell, RefCell};

    #[derive(Default)]
    struct Recorded {
        begun: RefCell<Vec<u32>>,
        ended: RefCell<Vec<u32>>,
    }

    impl Power for &Recorded {
        type Token = u32;

        fn begin(&self) -> u32 {
            let mut begun = self.begun.borrow_mut();
            let token = u32::try_from(begun.len()).expect("few tokens") + 1;
            begun.push(token);
            token
        }

        fn end(&self, token: u32) {
            self.ended.borrow_mut().push(token);
        }
    }

    struct Window {
        visible: Cell<bool>,
        obeys: Cell<bool>,
        readable: Cell<bool>,
    }

    impl Window {
        fn hidden() -> Self {
            Self {
                visible: Cell::new(false),
                obeys: Cell::new(true),
                readable: Cell::new(true),
            }
        }
    }

    impl Surface for Window {
        fn present(&self, visible: bool) {
            if self.obeys.get() {
                self.visible.set(visible);
            }
        }

        fn visible(&self) -> Option<bool> {
            self.readable.get().then(|| self.visible.get())
        }
    }

    fn tokens(power: &Recorded) -> (Vec<u32>, Vec<u32>) {
        (power.begun.borrow().clone(), power.ended.borrow().clone())
    }

    #[test]
    fn a_hidden_start_holds_one_token_until_the_window_shows() {
        let power = Recorded::default();
        let mut activity = Activity::new(&power);
        let window = Window::hidden();

        activity.turn(&window, false);
        activity.turn(&window, false);

        assert_eq!(tokens(&power), (vec![1], vec![]));
    }

    #[test]
    fn a_show_ends_the_same_token_once_and_a_hide_begins_one() {
        let power = Recorded::default();
        let mut activity = Activity::new(&power);
        let window = Window::hidden();

        for visible in [false, true, true, false, false, true] {
            activity.turn(&window, visible);
        }

        assert_eq!(tokens(&power), (vec![1, 2], vec![1, 2]));
    }

    #[test]
    fn a_failed_change_keeps_the_token_of_the_visibility_that_holds() {
        let power = Recorded::default();
        let mut activity = Activity::new(&power);
        let window = Window::hidden();
        activity.turn(&window, false);

        window.obeys.set(false);
        assert_eq!(activity.turn(&window, true), Some(false));
        assert_eq!(tokens(&power), (vec![1], vec![]));

        window.obeys.set(true);
        activity.turn(&window, true);
        window.obeys.set(false);
        assert_eq!(activity.turn(&window, false), Some(true));
        assert_eq!(tokens(&power), (vec![1], vec![1]));

        window.obeys.set(true);
        window.readable.set(false);
        assert_eq!(activity.turn(&window, false), None);
        assert_eq!(tokens(&power), (vec![1], vec![1]));
    }
}
