// macOS: keep Merge fully awake. A live console often sits behind OBS / ProPresenter, and macOS
// would otherwise "App Nap" it and throttle the web view's timers, delaying console updates.
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <CoreAudio/CoreAudio.h>
#include <juce_core/juce_core.h>
#include <functional>
#include <algorithm>
#include <cstring>
#include <map>
#include <string>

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

// ---- Audio Units without Apple Silicon code
// macOS runs such a plugin in a separate helper process under Rosetta (AUHostingCompatibilityService),
// and every audio block makes a round trip to it: playback can break up badly with low CPU use.
static std::string fourCCKey (CFStringRef s)
{
    char buf[16] = {};
    if (s == nullptr || ! CFStringGetCString (s, buf, sizeof (buf), kCFStringEncodingMacRoman)) return {};
    return std::string (buf, std::min<size_t> (4, std::strlen (buf)));
}

static void scanComponentFolder (NSString* folder, std::map<std::string, bool>& intelOnly)
{
    NSArray<NSString*>* names = [[NSFileManager defaultManager] contentsOfDirectoryAtPath: folder error: nil];
    for (NSString* name in names)
    {
        if (! [name.pathExtension isEqualToString: @"component"]) continue;
        NSURL* url = [NSURL fileURLWithPath: [folder stringByAppendingPathComponent: name]];
        CFBundleRef bundle = CFBundleCreate (kCFAllocatorDefault, (__bridge CFURLRef) url);
        if (bundle == nullptr) continue;
        bool arm = false, any = false;
        if (CFArrayRef archs = CFBundleCopyExecutableArchitectures (bundle))
        {
            for (CFIndex k = 0; k < CFArrayGetCount (archs); ++k)
            {
                SInt32 a = 0;
                CFNumberGetValue ((CFNumberRef) CFArrayGetValueAtIndex (archs, k), kCFNumberSInt32Type, &a);
                any = true;
                if (a == 0x0100000c) arm = true; // kCFBundleExecutableArchitectureARM64
            }
            CFRelease (archs);
        }
        if (CFArrayRef comps = (CFArrayRef) CFBundleGetValueForInfoDictionaryKey (bundle, CFSTR ("AudioComponents")))
        {
            if (CFGetTypeID (comps) == CFArrayGetTypeID())
                for (CFIndex k = 0; k < CFArrayGetCount (comps); ++k)
                {
                    CFDictionaryRef d = (CFDictionaryRef) CFArrayGetValueAtIndex (comps, k);
                    if (CFGetTypeID (d) != CFDictionaryGetTypeID()) continue;
                    const auto key = fourCCKey ((CFStringRef) CFDictionaryGetValue (d, CFSTR ("type"))) + ","
                                   + fourCCKey ((CFStringRef) CFDictionaryGetValue (d, CFSTR ("subtype"))) + ","
                                   + fourCCKey ((CFStringRef) CFDictionaryGetValue (d, CFSTR ("manufacturer")));
                    intelOnly[key] = any && ! arm;
                }
        }
        CFRelease (bundle);
    }
}

/** codes: "type,subtype,manufacturer" (as in a JUCE Audio Unit identifier). True if the plugin's
    bundle has no Apple Silicon (arm64) code. Only meaningful on Apple Silicon Macs. */
bool macAudioUnitIsIntelOnly (const juce::String& codes)
{
   #if defined (__arm64__) || defined (__aarch64__)
    static std::map<std::string, bool> intelOnly = [] {
        std::map<std::string, bool> m;
        scanComponentFolder (@"/Library/Audio/Plug-Ins/Components", m);
        scanComponentFolder ([NSHomeDirectory() stringByAppendingPathComponent: @"Library/Audio/Plug-Ins/Components"], m);
        return m;
    }();
    const auto it = intelOnly.find (codes.toStdString());
    return it != intelOnly.end() && it->second;
   #else
    juce::ignoreUnused (codes);
    return false;
   #endif
}


// ======================================================================= master clock
// Two different devices for input and output (e.g. SoundGrid in, the MacBook speakers out): instead
// of bridging two free-running clocks (which slips: dropouts), Merge makes a private aggregate
// device - the chosen device is the clock, macOS resamples the other with drift correction - and
// opens that as one device. Private: only Merge sees it, and it's removed when Merge quits.
static AudioObjectID gClockAggregate = 0;
static const CFStringRef kMergeAggregateUID = CFSTR ("audio.merge.clock-aggregate");

static juce::String cfToString (CFStringRef s)
{
    if (s == nullptr) return {};
    return juce::String::fromCFString (s);
}

static std::vector<AudioObjectID> allDevices()
{
    AudioObjectPropertyAddress a { kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize (kAudioObjectSystemObject, &a, 0, nullptr, &size) != noErr || size == 0) return {};
    std::vector<AudioObjectID> ids (size / sizeof (AudioObjectID));
    if (AudioObjectGetPropertyData (kAudioObjectSystemObject, &a, 0, nullptr, &size, ids.data()) != noErr) return {};
    ids.resize (size / sizeof (AudioObjectID));
    return ids;
}

static juce::String deviceString (AudioObjectID dev, AudioObjectPropertySelector sel)
{
    AudioObjectPropertyAddress a { sel, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    CFStringRef s = nullptr;
    UInt32 size = sizeof (s);
    if (AudioObjectGetPropertyData (dev, &a, 0, nullptr, &size, &s) != noErr || s == nullptr) return {};
    auto out = cfToString (s);
    CFRelease (s);
    return out;
}

static int deviceChannels (AudioObjectID dev, bool input)
{
    AudioObjectPropertyAddress a { kAudioDevicePropertyStreamConfiguration, input ? kAudioDevicePropertyScopeInput : kAudioDevicePropertyScopeOutput, kAudioObjectPropertyElementMain };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize (dev, &a, 0, nullptr, &size) != noErr || size == 0) return 0;
    std::vector<char> buf (size);
    auto* list = reinterpret_cast<AudioBufferList*> (buf.data());
    if (AudioObjectGetPropertyData (dev, &a, 0, nullptr, &size, list) != noErr) return 0;
    int n = 0;
    for (UInt32 i = 0; i < list->mNumberBuffers; ++i) n += (int) list->mBuffers[i].mNumberChannels;
    return n;
}

static NSString* ns (const juce::String& s) { return [NSString stringWithUTF8String: s.toRawUTF8()]; }

static AudioObjectID deviceNamed (const juce::String& name)
{
    for (auto id : allDevices())
        if (deviceString (id, kAudioObjectPropertyName) == name) return id;
    return 0;
}

void macDestroyClockAggregate()
{
    if (gClockAggregate != 0) AudioHardwareDestroyAggregateDevice (gClockAggregate);
    gClockAggregate = 0;
    // one left by an earlier run that didn't quit cleanly
    for (auto id : allDevices())
        if (deviceString (id, kAudioDevicePropertyDeviceUID) == cfToString (kMergeAggregateUID)) AudioHardwareDestroyAggregateDevice (id);
}

/** Input and output devices as one, with `clockIsInput` choosing the clock. On success: the name
    to open, and how many output channels of the input device come first (to skip). */
bool macCreateClockAggregate (const juce::String& inName, const juce::String& outName, bool clockIsInput,
                              juce::String& aggregateName, int& outputOffset, juce::String& error)
{
    macDestroyClockAggregate();
    const auto inDev = deviceNamed (inName), outDev = deviceNamed (outName);
    if (inDev == 0 || outDev == 0) { error = "can't find " + (inDev == 0 ? inName : outName); return false; }
    const auto inUID = deviceString (inDev, kAudioDevicePropertyDeviceUID), outUID = deviceString (outDev, kAudioDevicePropertyDeviceUID);
    if (inUID.isEmpty() || outUID.isEmpty()) { error = "no device ID"; return false; }
    aggregateName = "Merge: " + inName + " + " + outName;
    // input device first: its inputs are the aggregate's first inputs; its outputs come before the
    // output device's, so Merge skips them (outputOffset)
    NSDictionary* inSub = @{ @kAudioSubDeviceUIDKey: ns (inUID), @kAudioSubDeviceDriftCompensationKey: @(clockIsInput ? 0 : 1),
                             @kAudioSubDeviceDriftCompensationQualityKey: @(kAudioSubDeviceDriftCompensationMaxQuality) };
    NSDictionary* outSub = @{ @kAudioSubDeviceUIDKey: ns (outUID), @kAudioSubDeviceDriftCompensationKey: @(clockIsInput ? 1 : 0),
                              @kAudioSubDeviceDriftCompensationQualityKey: @(kAudioSubDeviceDriftCompensationMaxQuality) };
    NSDictionary* desc = @{ @kAudioAggregateDeviceNameKey: ns (aggregateName),
                            @kAudioAggregateDeviceUIDKey: @"audio.merge.clock-aggregate",
                            @kAudioAggregateDeviceIsPrivateKey: @1,
                            @kAudioAggregateDeviceIsStackedKey: @0,
                            @"master": ns (clockIsInput ? inUID : outUID),
                            @kAudioAggregateDeviceSubDeviceListKey: @[ inSub, outSub ] };
    AudioObjectID agg = 0;
    const OSStatus err = AudioHardwareCreateAggregateDevice ((__bridge CFDictionaryRef) desc, &agg);
    if (err != noErr || agg == 0) { error = "macOS refused the aggregate device (" + juce::String ((int) err) + ")"; return false; }
    gClockAggregate = agg;
    outputOffset = deviceChannels (inDev, false);
    // the new device takes a moment to appear under its name
    for (int i = 0; i < 40 && deviceNamed (aggregateName) == 0; ++i) juce::Thread::sleep (25);
    return true;
}
} // namespace merge
