use crate::need::{Change, link_or_accounts};
use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, msg_send};
use objc2_foundation::{NSArray, NSBundle, NSDictionary, NSError, NSString, ns_string};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use ownmcp_control::generated::AccountInNeed;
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
        let answered = RcBlock::new(|_: Bool, error: *mut NSError| failed(error));
        UNUserNotificationCenter::currentNotificationCenter().requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert, &answered);
    }
}

fn deliver(change: Change) {
    let center = UNUserNotificationCenter::currentNotificationCenter();
    if !change.fine.is_empty() {
        let fine: Vec<_> = change.fine.iter().map(|account| NSString::from_str(account)).collect();
        center.removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&fine));
    }
    for need in &change.told {
        let taken = RcBlock::new(failed);
        center.addNotificationRequest_withCompletionHandler(&request(need), Some(&taken));
    }
}

fn request(need: &AccountInNeed) -> Retained<UNNotificationRequest> {
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(&need.title));
    content.setBody(&NSString::from_str(&need.text));
    let known = NSDictionary::from_slices(&[ns_string!("link")], &[&*NSString::from_str(&need.link)]);
    unsafe { content.setUserInfo(&Retained::cast_unchecked::<NSDictionary>(known)) };
    UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&need.account), &content, None)
}
