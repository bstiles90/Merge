cmake_minimum_required(VERSION 3.22)
project(MergeEngine VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

option(MERGE_BUILD_TEST_PLUGIN "Build the MergeTestGain VST3 used by the self-tests" ON)
# Merge Intelligence Beta: the same console as a separate app (own name, bundle id, settings
# folder and default port) for research-only Intelligence testing. Off = the production Merge app.
option(MERGE_INTELLIGENCE_EDITION "Build Merge Intelligence Beta instead of Merge" OFF)
if(MERGE_INTELLIGENCE_EDITION)
  set(MERGE_PRODUCT_NAME "Merge Intelligence Beta")
  set(MERGE_BUNDLE_ID "audio.merge.intelligence-beta")
  set(MERGE_MIC_TEXT "Merge Intelligence Beta needs access to your audio interface inputs.")
  set(MERGE_EDITION_DEFS "MERGE_APP_NAME=\"Merge Intelligence Beta\"" "MERGE_DATA_FOLDER=\"Merge Intelligence Beta\""
                         MERGE_DEFAULT_PORT=18640 MERGE_INTELLIGENCE=1)
else()
  set(MERGE_PRODUCT_NAME "Merge")
  set(MERGE_BUNDLE_ID "audio.merge.engine")
  set(MERGE_MIC_TEXT "Merge Engine needs access to your audio interface inputs.")
  set(MERGE_EDITION_DEFS)
endif()
set(MERGE_ASIO_SDK_DIR "" CACHE PATH "Path to the Steinberg ASIO SDK (Windows only, enables ASIO)")

include(FetchContent)
FetchContent_Declare(JUCE
  GIT_REPOSITORY https://github.com/juce-framework/JUCE.git
  GIT_TAG 8.0.9
  GIT_SHALLOW TRUE)
FetchContent_MakeAvailable(JUCE)

# Windows: WebView2 (Edge) renders the console; link it statically so there's no extra DLL
if(WIN32)
  set(MERGE_WEBVIEW2_ARGS NEEDS_WEBVIEW2 TRUE)
endif()

juce_add_gui_app(MergeEngine
  ${MERGE_WEBVIEW2_ARGS}
  NEEDS_WEB_BROWSER TRUE
  PRODUCT_NAME "${MERGE_PRODUCT_NAME}"
  COMPANY_NAME "Merge"
  BUNDLE_ID "${MERGE_BUNDLE_ID}"
  VERSION ${PROJECT_VERSION}
  # app icon: JUCE makes the macOS .icns and the Windows .ico from this 1024x1024 PNG
  ICON_BIG "${CMAKE_CURRENT_SOURCE_DIR}/resources/icon.png"
  # Audio-interface inputs on macOS need the microphone permission
  MICROPHONE_PERMISSION_ENABLED TRUE
  MICROPHONE_PERMISSION_TEXT "${MERGE_MIC_TEXT}"
  # Hosting third-party plugins (incl. iLok/PACE, Waves, NI, UA protected ones) from a signed,
  # notarized app: allow loading code signed by other vendors, and the JIT / executable-memory
  # exceptions some copy protection needs. The App Sandbox must stay off (iLok service, USB keys).
  HARDENED_RUNTIME_ENABLED TRUE
  HARDENED_RUNTIME_OPTIONS
    com.apple.security.cs.disable-library-validation
    com.apple.security.cs.allow-jit
    com.apple.security.cs.allow-unsigned-executable-memory
    com.apple.security.device.audio-input
  APP_SANDBOX_ENABLED FALSE
  # network MIDI (RTP-MIDI control surfaces): macOS asks before an app uses the local network
  PLIST_TO_MERGE "<plist><dict><key>NSLocalNetworkUsageDescription</key><string>Merge connects to network MIDI control surfaces (RTP-MIDI / Bonjour).</string><key>NSBonjourServices</key><array><string>_apple-midi._udp</string></array></dict></plist>")

# Keep Merge's own symbols (its copy of JUCE above all) private. Otherwise the app exports them and
# macOS binds a plugin's matching weak symbols to Merge's copy: a plugin built with another JUCE
# version (e.g. Supertone Clear, JUCE 8.0.10) then runs half on its own JUCE, half on ours, and
# corrupts memory as soon as it opens its editor.
set_target_properties(MergeEngine PROPERTIES
  C_VISIBILITY_PRESET hidden
  CXX_VISIBILITY_PRESET hidden
  OBJC_VISIBILITY_PRESET hidden
  OBJCXX_VISIBILITY_PRESET hidden
  VISIBILITY_INLINES_HIDDEN ON)

target_sources(MergeEngine PRIVATE
  src/Main.cpp
  src/Engine.cpp
  src/Osc.cpp
  src/Soak.cpp
  src/Mixer.cpp
  src/CrashGuard.cpp
  src/MidiPorts.cpp
  src/NetworkMidi.cpp
  src/RtpMidi.cpp
  src/BonjourWin.cpp
  src/Multitrack.cpp
  src/Plan.cpp
  src/PluginHost.cpp
  src/WebSocketServer.cpp
  src/BoothRemote.cpp
  src/SelfTest.cpp
  src/TruePeak.cpp
  src/ConsoleWindow.cpp)
if(APPLE)
  target_sources(MergeEngine PRIVATE src/MacSupport.mm src/NetworkMidiMac.mm)
endif()

target_compile_definitions(MergeEngine PRIVATE
  JUCE_PLUGINHOST_VST3=1
  JUCE_PLUGINHOST_AU=1
  JUCE_PLUGINHOST_LV2=0
  JUCE_WEB_BROWSER=1                     # the console UI is embedded in the app window
  JUCE_USE_WIN_WEBVIEW2_WITH_STATIC_LINKING=1
  JUCE_USE_CURL=0
  JUCE_JACK=0
  JUCE_MODAL_LOOPS_PERMITTED=1
  JUCE_APPLICATION_NAME_STRING="$<TARGET_PROPERTY:MergeEngine,JUCE_PRODUCT_NAME>"
  JUCE_APPLICATION_VERSION_STRING="$<TARGET_PROPERTY:MergeEngine,JUCE_VERSION>"
  MERGE_ENGINE_VERSION="${PROJECT_VERSION}"
  ${MERGE_EDITION_DEFS})

if(WIN32 AND MERGE_ASIO_SDK_DIR)
  target_include_directories(MergeEngine PRIVATE "${MERGE_ASIO_SDK_DIR}/common")
  target_compile_definitions(MergeEngine PRIVATE JUCE_ASIO=1)
endif()

target_link_libraries(MergeEngine
  PRIVATE
    juce::juce_audio_utils
    juce::juce_audio_processors
    juce::juce_audio_devices
    juce::juce_dsp
    juce::juce_gui_basics
    juce::juce_gui_extra
    juce::juce_osc
  PUBLIC
    juce::juce_recommended_config_flags
    juce::juce_recommended_warning_flags)

# Bundle the built console (npm run build -> ../dist) into the app:
#   macOS: Merge.app/Contents/Resources/ui    Windows/Linux: <exe dir>/ui
set(MERGE_UI_DIST "${CMAKE_CURRENT_SOURCE_DIR}/../dist")
if(APPLE)
  set(MERGE_UI_DEST "$<TARGET_BUNDLE_CONTENT_DIR:MergeEngine>/Resources/ui")
else()
  set(MERGE_UI_DEST "$<TARGET_FILE_DIR:MergeEngine>/ui")
endif()
# Runs on every build (not only when the engine relinks), so console-only changes are picked up.
set(MERGE_BUNDLE_COMMANDS
  COMMAND ${CMAKE_COMMAND} -DSRC=${MERGE_UI_DIST} -DDEST=${MERGE_UI_DEST} -P ${CMAKE_CURRENT_SOURCE_DIR}/cmake/CopyUi.cmake)
if(APPLE)
  # Adding the UI changes the bundle after the linker signed it, which macOS reports as
  # "damaged". Re-sign the whole bundle (ad-hoc) so the signature covers the UI files.
  list(APPEND MERGE_BUNDLE_COMMANDS
    COMMAND codesign --force --deep --sign - "$<TARGET_BUNDLE_DIR:MergeEngine>"
    COMMAND codesign --verify --deep --strict "$<TARGET_BUNDLE_DIR:MergeEngine>")
endif()
add_custom_target(MergeBundleUi ALL ${MERGE_BUNDLE_COMMANDS} VERBATIM)
add_dependencies(MergeBundleUi MergeEngine)

if(MERGE_BUILD_TEST_PLUGIN)
  add_subdirectory(testplugin)
endif()
