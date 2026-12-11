#import <AppKit/AppKit.h>
#import <UserNotifications/UserNotifications.h>

static NSString *const reminderPrefix = @"homeworkbook.assignment-reminder.";

void homeworkbook_observe_macos_reminder_changes(void (*refresh)(void)) {
    void (^reschedule)(NSNotification *) = ^(NSNotification *notification) {
        (void)notification;
        refresh();
    };
    for (NSNotificationName name in @[NSSystemTimeZoneDidChangeNotification, NSSystemClockDidChangeNotification]) {
        [NSNotificationCenter.defaultCenter addObserverForName:name object:nil queue:nil usingBlock:reschedule];
    }
    [NSWorkspace.sharedWorkspace.notificationCenter addObserverForName:NSWorkspaceDidWakeNotification
        object:nil queue:nil usingBlock:reschedule];
}

@interface HomeworkReminderDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation HomeworkReminderDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler {
    if ([notification.request.identifier hasPrefix:reminderPrefix]) {
        completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
    } else {
        completionHandler(UNNotificationPresentationOptionNone);
    }
}
@end

static UNUserNotificationCenter *reminderCenter(void) {
    if (NSBundle.mainBundle.bundleIdentifier.length == 0) return nil;
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    static HomeworkReminderDelegate *delegate;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        delegate = [HomeworkReminderDelegate new];
        center.delegate = delegate;
    });
    return center;
}

// 0: undetermined, 1: authorized, 2: denied, -1: no bundle, -2: API/timeout error.
int homeworkbook_reminders_permission(bool request) {
    @autoreleasepool {
        @try {
            UNUserNotificationCenter *center = reminderCenter();
            if (!center) return -1;
            dispatch_semaphore_t queried = dispatch_semaphore_create(0);
            __block UNAuthorizationStatus status;
            [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
                status = settings.authorizationStatus;
                dispatch_semaphore_signal(queried);
            }];
            if (dispatch_semaphore_wait(queried, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC))) return -2;
            if (status != UNAuthorizationStatusNotDetermined) {
                return status == UNAuthorizationStatusDenied ? 2 : 1;
            }
            if (!request) return 0;
            dispatch_semaphore_t answered = dispatch_semaphore_create(0);
            __block int result = -2;
            [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert completionHandler:^(BOOL granted, NSError *error) {
                result = error ? -2 : granted ? 1 : 2;
                dispatch_semaphore_signal(answered);
            }];
            if (dispatch_semaphore_wait(answered, dispatch_time(DISPATCH_TIME_NOW, 120 * NSEC_PER_SEC))) return -2;
            return result;
        } @catch (__unused NSException *error) {
            return -2;
        }
    }
}

int homeworkbook_reminders_update(const char *json) {
    @autoreleasepool {
        @try {
            UNUserNotificationCenter *center = reminderCenter();
            if (!center) return -1;
            NSArray<NSDictionary *> *requested = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:json length:strlen(json)] options:0 error:NULL];
            if (!requested) return -2;

            dispatch_semaphore_t queried = dispatch_semaphore_create(0);
            __block NSArray<UNNotificationRequest *> *pending;
            [center getPendingNotificationRequestsWithCompletionHandler:^(NSArray<UNNotificationRequest *> *items) {
                pending = items;
                dispatch_semaphore_signal(queried);
            }];
            if (dispatch_semaphore_wait(queried, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC))) return -2;

            NSMutableDictionary<NSString *, UNNotificationRequest *> *existing = [NSMutableDictionary dictionary];
            for (UNNotificationRequest *item in pending) {
                if ([item.identifier hasPrefix:reminderPrefix]) existing[item.identifier] = item;
            }

            NSMutableSet<NSString *> *requestedIDs = [NSMutableSet set];
            for (NSDictionary *item in requested) [requestedIDs addObject:item[@"id"]];
            NSMutableArray<NSString *> *expired = [NSMutableArray array];
            for (NSString *identifier in existing) {
                if (![requestedIDs containsObject:identifier]) [expired addObject:identifier];
            }
            if (expired.count) [center removePendingNotificationRequestsWithIdentifiers:expired];

            NSCalendar *calendar = [[NSCalendar alloc] initWithCalendarIdentifier:NSCalendarIdentifierGregorian];
            calendar.timeZone = [NSTimeZone timeZoneForSecondsFromGMT:0];
            dispatch_group_t writes = dispatch_group_create();
            NSMutableArray<NSError *> *failures = [NSMutableArray array];
            for (NSDictionary *item in requested) {
                NSString *identifier = item[@"id"];
                NSNumber *timestamp = item[@"timestamp"];
                NSString *body = item[@"body"];
                UNNotificationContent *previous = existing[identifier].content;
                if ([previous.userInfo[@"timestamp"] isEqual:timestamp] && [previous.body isEqualToString:body]) continue;
                NSDate *fireDate = [NSDate dateWithTimeIntervalSince1970:timestamp.doubleValue];
                if (fireDate.timeIntervalSinceNow <= 0) {
                    if (previous) [center removePendingNotificationRequestsWithIdentifiers:@[ identifier ]];
                    continue;
                }
                NSDateComponents *components = [calendar components:NSCalendarUnitYear | NSCalendarUnitMonth | NSCalendarUnitDay |
                    NSCalendarUnitHour | NSCalendarUnitMinute | NSCalendarUnitSecond fromDate:fireDate];
                components.calendar = calendar;
                components.timeZone = calendar.timeZone;
                UNMutableNotificationContent *content = [UNMutableNotificationContent new];
                content.title = @"作业簿";
                content.body = body;
                content.userInfo = @{ @"timestamp": timestamp };
                UNCalendarNotificationTrigger *trigger = [UNCalendarNotificationTrigger triggerWithDateMatchingComponents:components repeats:NO];
                UNNotificationRequest *reminder = [UNNotificationRequest requestWithIdentifier:identifier content:content trigger:trigger];
                dispatch_group_enter(writes);
                [center addNotificationRequest:reminder withCompletionHandler:^(NSError *error) {
                    if (error) @synchronized(failures) { [failures addObject:error]; }
                    dispatch_group_leave(writes);
                }];
            }
            if (dispatch_group_wait(writes, dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC))) return -2;
            return failures.count ? -2 : 0;
        } @catch (__unused NSException *error) {
            return -2;
        }
    }
}
