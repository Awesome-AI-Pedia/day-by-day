#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#import <UserNotifications/UserNotifications.h>

static EventHotKeyRef hotkey;
static EventHotKeyRef searchKey;
static void (*panelAction)(int);
static void (*openJot)(void);

static OSStatus handleShortcut(EventHandlerCallRef next, EventRef event, void *context) {
    (void)next;
    (void)context;
    EventHotKeyID key;
    OSStatus status = GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID,
                                       NULL, sizeof(key), NULL, &key);
    if (status || key.signature != 'Rili') return eventNotHandledErr;
    if (key.id == 2 && panelAction) { [NSApp activateIgnoringOtherApps:YES]; panelAction(4); }
    else if (key.id == 1 && openJot) openJot();
    return noErr;
}

static int installHandler(void) {
    static BOOL installed;
    if (!installed) {
        EventTypeSpec type = {kEventClassKeyboard, kEventHotKeyPressed};
        if (InstallApplicationEventHandler(handleShortcut, 1, &type, NULL, NULL)) return 1;
        installed = YES;
    }
    return 0;
}

int book_register(int choice, void (*callback)(void)) {
    if (installHandler()) return 1;
    openJot = callback;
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
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
        didReceiveNotificationResponse:(UNNotificationResponse *)response
        withCompletionHandler:(void (^)(void))completion {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier] &&
        [response.notification.request.identifier hasPrefix:@"plan-"]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [NSApp activateIgnoringOtherApps:YES];
            if (panelAction) panelAction(7);
        });
    }
    completion();
}
@end

void book_install_notifications(void) {
    if (!NSBundle.mainBundle.bundleIdentifier) return;
    // UNUserNotificationCenter holds its delegate weakly.
    static RiliNotificationDelegate *delegate;
    delegate = [RiliNotificationDelegate new];
    UNUserNotificationCenter.currentNotificationCenter.delegate = delegate;
}

void book_watch_wake(void (*callback)(void)) {
    [NSWorkspace.sharedWorkspace.notificationCenter
        addObserverForName:NSWorkspaceDidWakeNotification object:nil
        queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *event) {
            (void)event;
            callback();
        }];
}

// Called on a worker thread. Never wait on the Cocoa main queue.
// These calls run on worker threads. A sync or launch must never prompt the
// user for permission. Only an explicit choice in the UI calls plan_authorize.
int plan_authorize(void) {
    @autoreleasepool {
        if (!NSBundle.mainBundle.bundleIdentifier) return 1;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block BOOL allowed = NO;
        [UNUserNotificationCenter.currentNotificationCenter
            requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
            completionHandler:^(BOOL granted, NSError *error) {
                allowed = granted && !error;
                dispatch_semaphore_signal(done);
            }];
        return dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 90 * NSEC_PER_SEC)) || !allowed;
    }
}

// Use the center's actual pending requests as the baseline, including after a
// restart. Plans in the same minute share a private, content-free notification.
int plan_reconcile(const int64_t *times, size_t count) {
    @autoreleasepool {
        if (!NSBundle.mainBundle.bundleIdentifier) return 1;
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block NSArray<UNNotificationRequest *> *pending;
        __block BOOL allowed = NO;
        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            allowed = settings.authorizationStatus == UNAuthorizationStatusAuthorized ||
                      settings.authorizationStatus == UNAuthorizationStatusProvisional;
            [center getPendingNotificationRequestsWithCompletionHandler:^(NSArray<UNNotificationRequest *> *list) {
                pending = list;
                dispatch_semaphore_signal(done);
            }];
        }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC))) return 1;
        NSMutableDictionary<NSString *, NSNumber *> *wanted = [NSMutableDictionary dictionary];
        for (size_t i = 0; i < count; i++) {
            NSNumber *at = @(times[i]);
            wanted[[@"plan-" stringByAppendingString:at.stringValue]] = at;
        }
        NSMutableArray<NSString *> *obsolete = [NSMutableArray array];
        for (UNNotificationRequest *item in pending) {
            if (![item.identifier hasPrefix:@"plan-"]) continue;
            if (!wanted[item.identifier]) [obsolete addObject:item.identifier];
            [wanted removeObjectForKey:item.identifier];
        }
        if (obsolete.count) [center removePendingNotificationRequestsWithIdentifiers:obsolete];
        if (count && !allowed) return 1;
        for (NSString *key in wanted) {
            NSTimeInterval delay = wanted[key].doubleValue - NSDate.date.timeIntervalSince1970;
            if (delay <= 0) continue;
            UNMutableNotificationContent *body = [UNMutableNotificationContent new];
            body.title = @"心迹 · 计划提醒";
            body.body = @"有计划到时间了，打开今日日程查看。";
            body.sound = UNNotificationSound.defaultSound;
            UNNotificationTrigger *trigger = [UNTimeIntervalNotificationTrigger
                triggerWithTimeInterval:MAX(1, delay) repeats:NO];
            UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:key
                                                                                    content:body trigger:trigger];
            __block BOOL failed = NO;
            [center addNotificationRequest:request withCompletionHandler:^(NSError *error) {
                failed = error != nil;
                dispatch_semaphore_signal(done);
            }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)) || failed) return 1;
        }
        return 0;
    }
}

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
            body.title = @"心迹 · 笔记提醒";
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

// The status panel is native, so opening it does not allocate another WebView.
@interface RiliPanel : NSObject <NSPopoverDelegate>
@property(strong) NSStatusItem *item;
@property(strong) NSPopover *popover;
@property(strong) NSArray<NSButton *> *plans;
@end

@implementation RiliPanel
- (NSButton *)button:(NSString *)title symbol:(NSString *)symbol tag:(NSInteger)tag frame:(NSRect)frame {
    NSButton *button = [NSButton buttonWithTitle:title target:self action:@selector(run:)];
    button.tag = tag;
    button.frame = frame;
    button.bordered = NO;
    button.alignment = NSTextAlignmentLeft;
    button.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
    if (symbol) {
        button.image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:nil];
        button.imagePosition = NSImageLeft;
        button.imageHugsTitle = YES;
        button.contentTintColor = NSColor.systemTealColor;
    }
    [self.popover.contentViewController.view addSubview:button];
    return button;
}
- (instancetype)init {
    if (!(self = [super init])) return nil;
    _item = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
    _item.button.image = [NSImage imageWithSystemSymbolName:@"calendar" accessibilityDescription:@"心迹快速面板"];
    _item.button.toolTip = @"心迹快速面板";
    _item.button.target = self;
    _item.button.action = @selector(toggle:);
    _popover = [NSPopover new];
    _popover.behavior = NSPopoverBehaviorTransient;
    _popover.delegate = self;
    NSViewController *content = [NSViewController new];
    content.view = [[NSView alloc] initWithFrame:NSMakeRect(0,0,308,318)];
    _popover.contentViewController = content;
    NSMutableArray *plans = [NSMutableArray array];
    for (NSInteger i = 0; i < 2; ++i) {
        CGFloat y = 273 - 97*i;
        NSButton *heading = [self button:i ? @"明天" : @"今天" symbol:nil tag:i+1 frame:NSMakeRect(20,y,265,30)];
        heading.font = [NSFont systemFontOfSize:17 weight:NSFontWeightSemibold];
        NSButton *plan = [self button:@"读取中…" symbol:nil tag:i+1 frame:NSMakeRect(20,y-59,266,58)];
        plan.font = [NSFont systemFontOfSize:13];
        plan.cell.wraps = YES;
        plan.cell.lineBreakMode = NSLineBreakByTruncatingTail;
        [plans addObject:heading];
        [plans addObject:plan];
    }
    _plans = plans;
    NSBox *rule = [[NSBox alloc] initWithFrame:NSMakeRect(18,103,272,1)];
    rule.boxType = NSBoxSeparator;
    [content.view addSubview:rule];
    [self button:@"  随手记" symbol:@"square.and.pencil" tag:3 frame:NSMakeRect(20,60,120,30)];
    [self button:@"  全局搜索" symbol:@"magnifyingglass" tag:4 frame:NSMakeRect(156,60,140,30)];
    [self button:@"  打开心迹" symbol:@"macwindow" tag:5 frame:NSMakeRect(20,16,120,30)];
    [self button:@"  退出心迹" symbol:@"power" tag:6 frame:NSMakeRect(156,16,140,30)];
    return self;
}
- (void)toggle:(id)sender {
    if (self.popover.shown) { [self.popover performClose:nil]; return; }
    [self.popover showRelativeToRect:self.item.button.bounds ofView:self.item.button preferredEdge:NSRectEdgeMinY];
    panelAction(0);
}
- (void)run:(NSButton *)sender {
    [self.popover performClose:nil];
    if (sender.tag != 6) [NSApp activateIgnoringOtherApps:YES];
    panelAction((int)sender.tag);
}
- (void)popoverDidClose:(NSNotification *)notification {
    self.plans[1].title = self.plans[3].title = @"读取中…";
}
@end

static RiliPanel *panel;

int book_panel_config(int enabled, int shortcut, void (*callback)(int)) {
    panelAction = callback;
    if (enabled && !panel) panel = [RiliPanel new];
    if (!enabled && panel) {
        [panel.popover performClose:nil];
        [NSStatusBar.systemStatusBar removeStatusItem:panel.item];
        panel = nil;
    }
    if (searchKey) UnregisterEventHotKey(searchKey);
    searchKey = NULL;
    if (!shortcut) return 0;
    if (installHandler()) return 1;
    return RegisterEventHotKey(shortcut == 1 ? kVK_ANSI_K : kVK_ANSI_F,
        optionKey | cmdKey, (EventHotKeyID){'Rili',2}, GetApplicationEventTarget(), 0, &searchKey);
}

void book_panel_data(const char *today, const char *tomorrow) {
    if (!panel.popover.shown) return;
    NSDateFormatter *format = [NSDateFormatter new];
    format.locale = [NSLocale localeWithLocaleIdentifier:@"zh_CN"];
    format.dateFormat = @"M月d日  EEEE";
    for (int i = 0; i < 2; ++i) {
        NSDate *date = [NSCalendar.currentCalendar dateByAddingUnit:NSCalendarUnitDay value:i toDate:NSDate.date options:0];
        panel.plans[i*2].title = [NSString stringWithFormat:@"%@    %@",i ? @"明天" : @"今天",[format stringFromDate:date]];
        panel.plans[i*2+1].title = [NSString stringWithUTF8String:i ? tomorrow : today];
    }
}
