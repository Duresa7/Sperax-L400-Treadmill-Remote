# Adapted from OpenTouchDeck (github.com/Duresa7/OpenTouchDeck), firmware/components/display/CMakeLists.txt at
# commit 082fa040. Licensed under the Apache License 2.0: see firmware/waveshare-idf/LICENSE-OpenTouchDeck.
# Changed: only display.c and panel_rgb.c; no console, perf tools or link-time wrappers.
idf_component_register(SRCS "display.c" "panel_rgb.c"
                       INCLUDE_DIRS "include"
                       PRIV_REQUIRES board esp_lcd esp_timer espressif__esp_lvgl_adapter lvgl__lvgl)
