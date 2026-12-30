use crate::need::{Change, Notice, link_or_accounts};
use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, msg_send};
use objc2_foundation::{NSArray, NSBundle, NSDictionary, NSError, NSString, ns_string};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use std::sync::mpsc::{Sender, channel};

type Open = Box<dyn Fn(String) + Send + Sync>;

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = Open]
    struct Presses;

    unsafe impl NSObjectProtocol for Presses {}

    unsafe impl UNUserNotificationCenterDelegate for Presses {
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn pressed(&self, _center: &UNUserNotificationCenter, response: &UNNotificationResponse, done: &DynBlock<dyn Fn()>) {
            let known = response.notification().request().content().userInfo();
            let link = known.objectForKey(ns_string!("link")).and_then(|link| link.downcast::<NSString>().ok());
            if link.is_none() {
                eprintln!("NoticeFailed: The pressed notification has no link");
            }
            (self.ivars())(link_or_accounts(link.map(|link| link.to_string())));
            done.call(());
        }

        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn comes(&self, _center: &UNUserNotificationCenter, _notification: &UNNotification, present: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
            present.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List,));
        }
    }
);

impl Presses {
    fn new(open: Open) -> Retained<Self> {
        let this = Self::alloc().set_ivars(open);
        unsafe { msg_send![super(this), init] }
    }
}

fn is_bundled() -> bool {
    NSBundle::mainBundle().bundleIdentifier().is_some()
}

pub fn start(open: impl Fn(String) + Send + Sync + 'static) -> Sender<Change> {
    let (sender, changes) = channel::<Change>();
    if is_bundled() {
        let presses = Presses::new(Box::new(open));
        UNUserNotificationCenter::currentNotificationCenter().setDelegate(Some(ProtocolObject::from_ref(&*presses)));
        let _ = Retained::into_raw(presses);
        std::thread::spawn(move || {
            for change in changes {
                deliver(change);
            }
        });
    }
    sender
}

fn failed(error: *mut NSError) {
    if let Some(error) = unsafe { error.as_ref() } {
        eprintln!("NoticeFailed: {}", error.localizedDescription());
    }
}

pub fn ask() {
    if is_bundled() {
        once_allowed(|| {});
    }
}

fn once_allowed(act: impl Fn() + 'static) {
    let answered = RcBlock::new(move |allowed: Bool, error: *mut NSError| {
        failed(error);
        if allowed.as_bool() {
            act();
        }
    });
    UNUserNotificationCenter::currentNotificationCenter().requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert, &answered);
}

fn deliver(change: Change) {
    if !change.fine.is_empty() {
        let fine: Vec<_> = change.fine.iter().map(|account| NSString::from_str(account)).collect();
        UNUserNotificationCenter::currentNotificationCenter().removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&fine));
    }
    for request in change.told.iter().map(request) {
        if change.asks {
            once_allowed(move || show(&request));
        } else {
            show(&request);
        }
    }
}

fn show(request: &UNNotificationRequest) {
    let taken = RcBlock::new(failed);
    UNUserNotificationCenter::currentNotificationCenter().addNotificationRequest_withCompletionHandler(request, Some(&taken));
}

fn request(notice: &Notice) -> Retained<UNNotificationRequest> {
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(&notice.title));
    content.setBody(&NSString::from_str(&notice.text));
    let known = NSDictionary::from_slices(&[ns_string!("link")], &[&*NSString::from_str(&notice.link)]);
    unsafe { content.setUserInfo(&Retained::cast_unchecked::<NSDictionary>(known)) };
    UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&notice.id), &content, None)
}
