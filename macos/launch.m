#import <Cocoa/Cocoa.h>
int main(void) {
 @autoreleasepool {
    NSBundle *bundle = NSBundle.mainBundle;
    NSTask *task = [NSTask new];
    task.executableURL = [bundle URLForAuxiliaryExecutable:@"node"];
    task.arguments = @[[bundle.resourcePath stringByAppendingPathComponent:@"src/bootstrap.js"]];
    NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
    [env removeObjectsForKeys:@[@"NODE_OPTIONS", @"NODE_PATH"]];
    task.environment = env;
    NSError *error = nil;
    if (![task launchAndReturnError:&error]) {
       [[NSAlert alertWithError:error] runModal];
       return 1;
    }
    return 0;
 }
}
