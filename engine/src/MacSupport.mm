// macOS: keep Merge fully awake. A live console often sits behind OBS / ProPresenter, and macOS
// would otherwise "App Nap" it and throttle the web view's timers, delaying console updates.
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#include <juce_core/juce_core.h>
#include <functional>

namespace merge
{

static void relaxWebViews (NSView* v)
{
    static Class wk = NSClassFromString (@"WKWebView");
    if (wk != nil && [v isKindOfClass: wk])
    {
        @try
        {
            // macOS 14+: WKPreferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicyNone (2)
            id prefs = [[v valueForKey: @"configuration"] valueForKey: @"preferences"];
            if ([prefs respondsToSelector: NSSelectorFromString (@"setInactiveSchedulingPolicy:")])
                [prefs setValue: @2 forKey: @"inactiveSchedulingPolicy"];
        }
        @catch (NSException*) {}
    }
    for (NSView* sub in [v subviews])
        relaxWebViews (sub);
}

void macKeepAwake (void* windowNSView)
{
    static id activity = nil;
    if (activity == nil)
    {
        activity = [[NSProcessInfo processInfo] beginActivityWithOptions: (NSActivityUserInitiated | NSActivityLatencyCritical)
                                                                  reason: @"Live audio console"];
       #if ! __has_feature(objc_arc)
        [activity retain];
       #endif
    }
    if (windowNSView != nullptr)
        relaxWebViews ((NSView*) windowNSView);
}

// ---- files dropped from Finder onto the console
// The console is a web page: it is told a file was dropped, but never where the file is on disk,
// and Merge plays audio from disk. So the window's WKWebView is hooked: the drop still goes to
// the page as usual (its own drag and drop keeps working), and the file paths plus the drop point
// (in the page's coordinates) are passed on to the engine.
static std::function<void (const juce::StringArray&, double, double)> gDropHandler;
static IMP gOriginalPerformDrag = nullptr;

static BOOL mergePerformDrag (id self, SEL cmd, id<NSDraggingInfo> info)
{
    BOOL handled = gOriginalPerformDrag != nullptr ? ((BOOL (*) (id, SEL, id<NSDraggingInfo>)) gOriginalPerformDrag) (self, cmd, info) : NO;
    if (! gDropHandler) return handled;
    NSArray<NSURL*>* urls = [[info draggingPasteboard] readObjectsForClasses: @[ [NSURL class] ]
                                                                     options: @{ NSPasteboardURLReadingFileURLsOnlyKey: @YES }];
    if (urls.count == 0) return handled;
    juce::StringArray paths;
    for (NSURL* u in urls)
        if (u.path != nil) paths.add (juce::String::fromUTF8 (u.path.UTF8String));
    NSView* view = (NSView*) self;
    const NSPoint p = [view convertPoint: [info draggingLocation] fromView: nil];
    const double y = view.isFlipped ? p.y : view.bounds.size.height - p.y;
    gDropHandler (paths, p.x, y);
    return YES;
}

static NSView* findWebView (NSView* v)
{
    static Class wk = NSClassFromString (@"WKWebView");
    if (wk != nil && [v isKindOfClass: wk]) return v;
    for (NSView* sub in [v subviews])
        if (NSView* found = findWebView (sub)) return found;
    return nil;
}

/** Returns false if the window's web view isn't there yet (try again a little later). */
bool macOnFileDrop (void* windowNSView, std::function<void (const juce::StringArray&, double, double)> handler)
{
    gDropHandler = std::move (handler);
    if (windowNSView == nullptr) return true;
    NSView* web = findWebView ((NSView*) windowNSView);
    if (web == nil) return false;
    Class cls = object_getClass (web);
    const SEL sel = @selector (performDragOperation:);
    if (class_getMethodImplementation (cls, sel) != (IMP) mergePerformDrag)
    {
        gOriginalPerformDrag = class_getMethodImplementation (cls, sel); // WebKit's own, possibly inherited
        class_replaceMethod (cls, sel, (IMP) mergePerformDrag, "B@:@");
    }
    return true;
}

} // namespace merge
