#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#import <UserNotifications/UserNotifications.h>

static EventHotKeyRef hotkey;
static void (*openJot)(void);

static OSStatus handleShortcut(EventHandlerCallRef next, EventRef event, void *context) {
    (void)next;
    (void)context;
    EventHotKeyID key;
    OSStatus status = GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID,
                                       NULL, sizeof(key), NULL, &key);
    if (status || key.signature != 'Rili') return eventNotHandledErr;
    openJot();
    return noErr;
}

int book_register(int choice, void (*callback)(void)) {
    if (!openJot) {
        EventTypeSpec type = {kEventClassKeyboard, kEventHotKeyPressed};
        if (InstallApplicationEventHandler(handleShortcut, 1, &type, NULL, NULL)) return 1;
        openJot = callback;
    }
    if (hotkey) UnregisterEventHotKey(hotkey);
    hotkey = NULL;
    if (!choice) return 0;
    UInt32 key = choice == 1 ? kVK_Space : (choice == 2 ? kVK_ANSI_N : kVK_ANSI_J);
    UInt32 flags = choice == 1 ? optionKey : (optionKey | cmdKey);
    return RegisterEventHotKey(key, flags, (EventHotKeyID){'Rili',1}, GetApplicationEventTarget(), 0, &hotkey);
}

int book_save_file(const char *name, const uint8_t *bytes, size_t size) {
    @autoreleasepool {
        NSSavePanel *panel = NSSavePanel.savePanel;
        panel.nameFieldStringValue = [NSString stringWithUTF8String:name].lastPathComponent;
        if ([panel runModal] != NSModalResponseOK) return 0;
        NSData *file = [NSData dataWithBytes:bytes length:size];
        return [file writeToURL:panel.URL options:NSDataWritingAtomic error:nil] ? 0 : 1;
    }
}

@interface RiliNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation RiliNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completion {
    completion(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList |
               UNNotificationPresentationOptionSound);
}
@end

void book_install_notifications(void) {
    if (!NSBundle.mainBundle.bundleIdentifier) return;
    // UNUserNotificationCenter holds its delegate weakly.
    static RiliNotificationDelegate *delegate;
    delegate = [RiliNotificationDelegate new];
    UNUserNotificationCenter.currentNotificationCenter.delegate = delegate;
}

// Called on a worker thread. Never wait on the Cocoa main queue.
int book_notification(const char *key, double seconds) {
    @autoreleasepool {
        if (!NSBundle.mainBundle.bundleIdentifier) return 1;
        NSString *identifier = [NSString stringWithUTF8String:key];
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        if (seconds <= 0) {
            [center removePendingNotificationRequestsWithIdentifiers:@[identifier]];
            return 0;
        }
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block int result = 1;
        [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
                             completionHandler:^(BOOL granted, NSError *error) {
            if (!granted || error) { dispatch_semaphore_signal(done); return; }
            UNMutableNotificationContent *body = [UNMutableNotificationContent new];
            body.title = @"月历 · 笔记提醒";
            body.body = [identifier hasPrefix:@"test-"] ? @"这是一条测试通知。" : @"有一篇笔记到了提醒时间。";
            body.sound = UNNotificationSound.defaultSound;
            NSTimeInterval delay = seconds - NSDate.date.timeIntervalSince1970;
            UNNotificationTrigger *trigger = [UNTimeIntervalNotificationTrigger
                triggerWithTimeInterval:MAX(1,delay) repeats:NO];
            UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:identifier
                                                                                    content:body trigger:trigger];
            [center addNotificationRequest:request withCompletionHandler:^(NSError *error) {
                result = error ? 1 : 0;
                dispatch_semaphore_signal(done);
            }];
        }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 90 * NSEC_PER_SEC))) return 1;
        return result;
    }
}

// An accepted request can still be delayed or suppressed by macOS.
int book_test_notification(void) {
    @autoreleasepool {
        NSString *key = [@"test-" stringByAppendingString:NSUUID.UUID.UUIDString];
        if (book_notification(key.UTF8String, NSDate.date.timeIntervalSince1970 + 2)) return 1;
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        for (int i = 0; i < 10; ++i) {
            [NSThread sleepForTimeInterval:1.0];
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            __block BOOL delivered = NO;
            [center getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *list) {
                for (UNNotification *item in list) {
                    if ([item.request.identifier isEqualToString:key]) {
                        delivered = YES;
                        break;
                    }
                }
                dispatch_semaphore_signal(done);
            }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC))) break;
            if (delivered) return 0;
        }
        return 2;
    }
}
