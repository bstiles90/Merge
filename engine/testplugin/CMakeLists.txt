# A tiny VST3 (gain + polarity, with latency) the engine self-tests host.
# macOS also builds it as an Audio Unit, so the self-test can host a real AU (the format FabFilter,
# Waves, iZotope ship on the Mac) through the same paths as the engineer's plugins
if(APPLE)
  set(MERGE_TEST_FORMATS VST3 AU)
else()
  set(MERGE_TEST_FORMATS VST3)
endif()

juce_add_plugin(MergeTestGain
  PRODUCT_NAME "Merge Test Gain"
  COMPANY_NAME "Merge"
  PLUGIN_MANUFACTURER_CODE Mrge
  PLUGIN_CODE MtGn
  FORMATS ${MERGE_TEST_FORMATS}
  AU_MAIN_TYPE kAudioUnitType_Effect
  IS_SYNTH FALSE
  NEEDS_MIDI_INPUT FALSE
  COPY_PLUGIN_AFTER_BUILD FALSE
  VST3_CATEGORIES Fx Tools)

target_sources(MergeTestGain PRIVATE TestGain.cpp)
target_compile_definitions(MergeTestGain PUBLIC JUCE_WEB_BROWSER=0 JUCE_USE_CURL=0 JUCE_VST3_CAN_REPLACE_VST2=0)
target_link_libraries(MergeTestGain
  PRIVATE juce::juce_audio_utils
  PUBLIC juce::juce_recommended_config_flags juce::juce_recommended_warning_flags)
