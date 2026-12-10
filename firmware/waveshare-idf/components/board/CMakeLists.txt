# From OpenTouchDeck (github.com/Duresa7/OpenTouchDeck), firmware/components/board/CMakeLists.txt at commit
# 082fa040, unchanged. Licensed under the Apache License 2.0: see firmware/waveshare-idf/LICENSE-OpenTouchDeck.
idf_component_register(SRCS "board.c" "ch422g.c"
                       INCLUDE_DIRS "include"
                       REQUIRES esp_driver_i2c
                       PRIV_REQUIRES esp_driver_gpio freertos)
