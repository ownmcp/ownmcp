#![cfg(any(windows, target_os = "linux"))]

mod shell;

#[cfg(target_os = "linux")]
use shell::the_pointer_reaches_the_page_at_the_client_origin;
use shell::{Rect, Shell, WITHIN, closed_header, the_page_fills_the_client_area_from_its_top};
#[cfg(target_os = "linux")]
use std::path::PathBuf;
#[cfg(target_os = "linux")]
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
mod uia {
    use super::Rect;
    use std::process::{Child, Command, Stdio};
    use windows::Win32::Foundation::RECT;
    use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
    use windows::Win32::System::Variant::VARIANT;
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationCondition, IUIAutomationElement, IUIAutomationInvokePattern, IUIAutomationTreeWalker, TreeScope_Children,
        UIA_ButtonControlTypeId, UIA_CONTROLTYPE_ID, UIA_ControlTypePropertyId, UIA_DocumentControlTypeId, UIA_InvokePatternId, UIA_ProcessIdPropertyId,
        UIA_TitleBarControlTypeId,
    };

    pub const REFERENCE: &str = "ownmcp-reference";
    pub const MINIMIZE: &str = "Minimize";
    pub const MAXIMIZE: &str = "Maximize";
    pub const RESTORE: &str = "Restore";
    pub const CLOSE: &str = "Close";
    const DEPTH: usize = 8;
    const ELEMENTS: usize = 150;

    #[derive(Clone, Debug)]
    pub struct Button {
        pub name: String,
        pub enabled: bool,
        pub invokable: bool,
    }

    #[derive(Clone, Debug, Default)]
    pub struct Tree {
        pub window: Option<Rect>,
        pub bar: Option<Rect>,
        pub buttons: Vec<Button>,
        pub documents: Vec<Rect>,
        elements: Vec<String>,
    }

    impl std::fmt::Display for Tree {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(
                formatter,
                "window {:?}, bar {:?}, buttons {:?}, documents {:?}, elements:",
                self.window, self.bar, self.buttons, self.documents
            )?;
            self.elements.iter().try_for_each(|element| write!(formatter, "\n{element}"))
        }
    }

    impl Tree {
        pub fn button(&self, name: &str) -> Option<&Button> {
            self.buttons.iter().find(|button| button.name == name)
        }

        pub fn invokable(&self, names: &[&str]) -> bool {
            self.bar.is_some() && names.iter().all(|name| self.button(name).is_some_and(|button| button.invokable))
        }
    }

    pub struct Reference(Child);

    impl Drop for Reference {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    impl Reference {
        pub fn start() -> Reference {
            let form = format!(
                "Add-Type -AssemblyName System.Windows.Forms; $form = New-Object System.Windows.Forms.Form; $form.Text = '{REFERENCE}'; [System.Windows.Forms.Application]::Run($form)"
            );
            Reference(
                Command::new("powershell.exe")
                    .args(["-NoProfile", "-NonInteractive", "-Command", &form])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap_or_else(|error| panic!("the reference window does not start: {error}")),
            )
        }

        pub fn pid(&self) -> u32 {
            self.0.id()
        }

        pub fn ended(&mut self) -> Option<String> {
            let status = self.0.try_wait().ok()??;
            let mut stderr = String::new();
            if let Some(mut pipe) = self.0.stderr.take() {
                let _ = std::io::Read::read_to_string(&mut pipe, &mut stderr);
            }
            Some(format!("{status}, stderr: {stderr}"))
        }
    }

    fn rect(bounds: RECT) -> Option<Rect> {
        (bounds.right > bounds.left && bounds.bottom > bounds.top).then(|| Rect {
            x: f64::from(bounds.left),
            y: f64::from(bounds.top),
            width: f64::from(bounds.right - bounds.left),
            height: f64::from(bounds.bottom - bounds.top),
        })
    }

    fn name(element: &IUIAutomationElement) -> String {
        unsafe { element.CurrentName() }.map(|name| name.to_string()).unwrap_or_default()
    }

    fn bounds(element: &IUIAutomationElement) -> Option<Rect> {
        unsafe { element.CurrentBoundingRectangle() }.ok().and_then(rect)
    }

    fn elements(element: &IUIAutomationElement, scope_condition: &IUIAutomationCondition) -> Vec<IUIAutomationElement> {
        let Ok(found) = (unsafe { element.FindAll(TreeScope_Children, scope_condition) }) else {
            return Vec::new();
        };
        let length = unsafe { found.Length() }.unwrap_or(0);
        (0..length).filter_map(|index| unsafe { found.GetElement(index) }.ok()).collect()
    }

    pub struct Automation(IUIAutomation);

    impl Automation {
        pub fn start() -> Automation {
            let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            Automation(
                unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.unwrap_or_else(|error| panic!("UI Automation does not start: {error}")),
            )
        }

        fn condition(&self, kind: UIA_CONTROLTYPE_ID) -> IUIAutomationCondition {
            unsafe { self.0.CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(kind.0)) }
                .unwrap_or_else(|error| panic!("UI Automation refuses a control type condition: {error}"))
        }

        fn window(&self, pid: u32, title: &str) -> Option<IUIAutomationElement> {
            let owned = unsafe {
                self.0
                    .CreatePropertyCondition(UIA_ProcessIdPropertyId, &VARIANT::from(i32::try_from(pid).ok()?))
            }
            .ok()?;
            let root = unsafe { self.0.GetRootElement() }.ok()?;
            elements(&root, &owned).into_iter().find(|window| name(window) == title)
        }

        fn bar(&self, window: &IUIAutomationElement) -> Option<IUIAutomationElement> {
            elements(window, &self.condition(UIA_TitleBarControlTypeId)).into_iter().next()
        }

        pub fn tree(&self, pid: u32, title: &str) -> Tree {
            let Some(window) = self.window(pid, title) else {
                return Tree::default();
            };
            let bar = self.bar(&window);
            let buttons = bar
                .as_ref()
                .map(|bar| elements(bar, &self.condition(UIA_ButtonControlTypeId)))
                .unwrap_or_default()
                .iter()
                .map(|button| Button {
                    name: name(button),
                    enabled: unsafe { button.CurrentIsEnabled() }.is_ok_and(|enabled| enabled.as_bool()),
                    invokable: unsafe { button.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }.is_ok(),
                })
                .collect();
            let mut tree = Tree {
                window: bounds(&window),
                bar: bar.as_ref().and_then(bounds),
                buttons,
                ..Tree::default()
            };
            if let Ok(walker) = unsafe { self.0.ControlViewWalker() } {
                walk(&walker, &window, 0, &mut tree);
            }
            tree
        }

        pub fn invoke(&self, pid: u32, title: &str, wanted: &str) {
            let button = self
                .window(pid, title)
                .and_then(|window| self.bar(&window))
                .and_then(|bar| {
                    elements(&bar, &self.condition(UIA_ButtonControlTypeId))
                        .into_iter()
                        .find(|button| name(button) == wanted)
                })
                .unwrap_or_else(|| panic!("the title bar of {title} has no {wanted} button: {}", self.tree(pid, title)));
            unsafe { button.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }
                .and_then(|pattern| unsafe { pattern.Invoke() })
                .unwrap_or_else(|error| panic!("UI Automation does not invoke {wanted}: {error}"));
        }
    }

    fn walk(walker: &IUIAutomationTreeWalker, element: &IUIAutomationElement, depth: usize, tree: &mut Tree) {
        if depth > DEPTH {
            return;
        }
        let mut child = unsafe { walker.GetFirstChildElement(element) }.ok();
        while let Some(current) = child {
            if tree.elements.len() >= ELEMENTS {
                return;
            }
            let kind = unsafe { current.CurrentControlType() }.unwrap_or_default();
            let class = unsafe { current.CurrentClassName() }.map(|class| class.to_string()).unwrap_or_default();
            let rect = bounds(&current);
            tree.elements.push(format!(
                "{}control {} {:?} class {class} rect {rect:?}",
                "  ".repeat(depth),
                kind.0,
                name(&current)
            ));
            if kind == UIA_DocumentControlTypeId {
                tree.documents.extend(rect);
            } else {
                walk(walker, &current, depth + 1, tree);
            }
            child = unsafe { walker.GetNextSiblingElement(&current) }.ok();
        }
    }
}

#[cfg(windows)]
#[test]
fn the_system_title_bar_sits_above_the_webview_and_each_button_works_through_ui_automation() {
    use uia::{CLOSE, MAXIMIZE, MINIMIZE, REFERENCE, RESTORE};
    let automation = uia::Automation::start();
    let mut reference = uia::Reference::start();
    let buttons = [MINIMIZE, MAXIMIZE, CLOSE];
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(ended) = reference.ended() {
            panic!("the reference window process ended before UI Automation saw its buttons: {ended}");
        }
        let tree = automation.tree(reference.pid(), REFERENCE);
        if tree.invokable(&buttons) {
            break;
        }
        if Instant::now() > deadline {
            assert!(tree.window.is_some(), "UI Automation finds no window titled {REFERENCE}: {tree}");
            eprintln!("OPEN-RUNNER: UI Automation exposes no invokable {buttons:?} in the title bar of the reference window: {tree}");
            return;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    drop(reference);

    let mut shell = Shell::start();
    let pid = shell.pid();
    let deadline = Instant::now() + WITHIN;
    let tree = loop {
        let tree = automation.tree(pid, "OwnMCP");
        if tree.bar.is_some() && !tree.documents.is_empty() {
            break tree;
        }
        assert!(Instant::now() < deadline, "the window has no title bar above a WebView document: {tree}");
        std::thread::sleep(Duration::from_millis(250));
    };
    let header = closed_header(&mut shell);
    let inner = the_page_fills_the_client_area_from_its_top(&mut shell, &header);
    let bar = tree.bar.unwrap_or_default();
    let document = tree.documents[0];
    assert!(
        bar.bottom() <= document.y,
        "the title bar {bar:?} reaches into the WebView {document:?}: {tree}"
    );
    assert!(document.near(inner), "the WebView {document:?} does not fill the client area {inner:?}: {tree}");
    for name in buttons {
        let button = tree.button(name).unwrap_or_else(|| panic!("the title bar has no {name} button: {tree}"));
        assert!(button.enabled, "the {name} button is disabled: {tree}");
        assert!(button.invokable, "the {name} button has no Invoke pattern: {tree}");
    }

    automation.invoke(pid, "OwnMCP", MINIMIZE);
    shell.until("a minimized window after Minimize", |window| window.miniaturized);
    shell.reset();

    automation.invoke(pid, "OwnMCP", MAXIMIZE);
    shell.until("a maximized window after Maximize", |window| window.zoomed);
    let deadline = Instant::now() + WITHIN;
    loop {
        let tree = automation.tree(pid, "OwnMCP");
        if tree.button(RESTORE).is_some_and(|button| button.enabled && button.invokable) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the maximized window shows no enabled, invokable Restore button: {tree}"
        );
        std::thread::sleep(Duration::from_millis(250));
    }
    automation.invoke(pid, "OwnMCP", RESTORE);
    shell.until("a restored window after Restore", |window| !window.zoomed && window.visible);
    shell.reset();

    shell.closes_to_hidden(|shell| automation.invoke(shell.pid(), "OwnMCP", CLOSE));
}

#[cfg(target_os = "linux")]
mod x11 {
    pub use super::shell::x11::*;

    pub const RC: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <theme><name>Clearlooks</name><titleLayout>NLIMC</titleLayout></theme>
</openbox_config>
"#;

    fn hex(text: &str) -> Option<u64> {
        u64::from_str_radix(text.trim().strip_prefix("0x")?, 16).ok()
    }

    pub fn viewable(id: u64) -> bool {
        info(id).contains("Map State: IsViewable")
    }

    pub fn parent(id: u64) -> Option<u64> {
        output("xwininfo", &["-children", "-id", &id.to_string()])
            .lines()
            .find_map(|line| hex(line.trim().strip_prefix("Parent window id:")?.split_whitespace().next()?))
    }

    pub fn children(id: u64) -> Vec<u64> {
        output("xwininfo", &["-children", "-id", &id.to_string()])
            .lines()
            .skip_while(|line| !line.trim_end().ends_with("children:") && !line.trim_end().ends_with("child:"))
            .skip(1)
            .filter_map(|line| hex(line.split_whitespace().next()?))
            .collect()
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Debug)]
struct Frame {
    client: Rect,
    outer: Rect,
    extents: [f64; 4],
    buttons: Vec<Rect>,
}

#[cfg(target_os = "linux")]
fn frame(pid: u32) -> Result<Frame, String> {
    let client = x11::client(pid).ok_or("no client window")?;
    let extents = x11::extents(client).ok_or_else(|| format!("the client {client:#x} has no _NET_FRAME_EXTENTS"))?;
    let outer_id = x11::parent(client).ok_or("the client has no parent")?;
    let outer = x11::geometry(outer_id).ok_or("the frame has no geometry")?;
    let client_rect = x11::geometry(client).ok_or("the client has no geometry")?;
    let band = outer.y + extents[2];
    let mut buttons: Vec<Rect> = x11::children(outer_id)
        .into_iter()
        .filter(|id| *id != client)
        .flat_map(|id| std::iter::once(id).chain(x11::children(id)))
        .filter(|id| x11::viewable(*id))
        .filter_map(x11::geometry)
        .filter(|rect| rect.width == rect.height && rect.width > 4.0 && rect.bottom() <= band)
        .collect();
    buttons.sort_by(|left, right| left.x.total_cmp(&right.x));
    Ok(Frame {
        client: client_rect,
        outer,
        extents,
        buttons: buttons.split_off(buttons.len().saturating_sub(3)),
    })
}

#[cfg(target_os = "linux")]
struct WindowManager(Child, PathBuf);

#[cfg(target_os = "linux")]
impl Drop for WindowManager {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        let _ = std::fs::remove_file(&self.1);
    }
}

#[cfg(target_os = "linux")]
fn openbox() -> WindowManager {
    let rc = std::env::temp_dir().join(format!("ownmcp-frames-openbox-{}.xml", std::process::id()));
    std::fs::write(&rc, x11::RC).unwrap_or_else(|error| panic!("the test cannot write {}: {error}", rc.display()));
    let child = Command::new("openbox")
        .arg("--config-file")
        .arg(&rc)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|error| panic!("openbox does not start: {error}"));
    let manager = WindowManager(child, rc);
    let deadline = Instant::now() + WITHIN;
    while !x11::output("xprop", &["-root", "_NET_SUPPORTING_WM_CHECK"]).contains("window id") {
        assert!(Instant::now() < deadline, "openbox does not manage the display within {WITHIN:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
    manager
}

#[cfg(target_os = "linux")]
fn framed(shell: &Shell, what: &str, wanted: impl Fn(&Frame) -> bool) -> Frame {
    let deadline = Instant::now() + WITHIN;
    loop {
        let found = frame(shell.pid());
        if let Ok(frame) = &found
            && wanted(frame)
        {
            return frame.clone();
        }
        assert!(Instant::now() < deadline, "no {what} within {WITHIN:?}, last {found:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(target_os = "linux")]
#[test]
fn openbox_draws_its_title_bar_above_the_webview_and_each_title_bar_button_works() {
    let _manager = openbox();
    let mut shell = Shell::start();
    let header = closed_header(&mut shell);
    let inner = shell.state().inner();
    let found = framed(&shell, "a framed client", |frame| frame.client.near(inner));
    let [left, _, top, bottom] = found.extents;
    eprintln!(
        "frame extents {:?}, frame {:?}, client {:?}, buttons {:?}",
        found.extents, found.outer, found.client, found.buttons
    );
    assert!(top > 0.0, "the frame has no title bar: {found:?}");
    assert_eq!(
        (found.client.x, found.client.y),
        (found.outer.x + left, found.outer.y + top),
        "the client does not start below the frame's title bar: {found:?}"
    );
    assert_eq!(
        found.outer.height,
        found.client.height + top + bottom,
        "the frame does not wrap the client: {found:?}"
    );
    assert_eq!(found.buttons.len(), 3, "the title bar has no three buttons: {found:?}");
    assert!(
        found.buttons.iter().all(|button| button.bottom() <= found.client.y),
        "a title bar button reaches into the client: {found:?}"
    );
    the_pointer_reaches_the_page_at_the_client_origin(&mut shell, &header, found.client);
    the_page_fills_the_client_area_from_its_top(&mut shell, &header);

    x11::click(found.buttons[0].centre());
    shell.until("a minimized window after a click on iconify", |window| window.miniaturized);
    shell.reset();

    let found = framed(&shell, "a framed client before maximize", |frame| frame.client.near(inner));
    x11::click(found.buttons[1].centre());
    shell.until("a maximized window after a click on maximize", |window| window.zoomed);
    let client = x11::client(shell.pid()).unwrap_or_else(|| panic!("the maximized window has no client"));
    let states = x11::states(client);
    assert!(
        states.contains("_NET_WM_STATE_MAXIMIZED_VERT") && states.contains("_NET_WM_STATE_MAXIMIZED_HORZ"),
        "the window manager does not record the maximized state: {states}"
    );
    let maximized = framed(&shell, "a maximized frame", |frame| frame.buttons.len() == 3);
    x11::click(maximized.buttons[1].centre());
    shell.until("a restored window after a second click on maximize", |window| !window.zoomed && window.visible);
    shell.reset();

    let found = framed(&shell, "a framed client before close", |frame| frame.client.near(inner));
    shell.closes_to_hidden(|_| x11::click(found.buttons[2].centre()));
}
