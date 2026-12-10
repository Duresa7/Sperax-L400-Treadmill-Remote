# Adapted from OpenTouchDeck (github.com/Duresa7/OpenTouchDeck), firmware/components/touch/CMakeLists.txt at commit
# 082fa040. Licensed under the Apache License 2.0: see firmware/waveshare-idf/LICENSE-OpenTouchDeck.
# Changed: only touch.c; no console, power, store or UI dependencies.
idf_component_register(SRCS "touch.c"
                       INCLUDE_DIRS "include"
                       PRIV_REQUIRES board esp_lcd esp_driver_gpio esp_driver_i2c
                                     espressif__esp_lcd_touch_gt911 espressif__esp_lvgl_adapter lvgl__lvgl)
