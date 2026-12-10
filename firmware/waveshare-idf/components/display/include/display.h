/* Adapted from OpenTouchDeck (github.com/Duresa7/OpenTouchDeck), firmware/components/display/include/display.h at
 * commit 082fa040. Licensed under the Apache License 2.0: see firmware/waveshare-idf/LICENSE-OpenTouchDeck.
 * Changed: landscape only, no console commands; a frame hook and lock wrappers are added. */

#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Builds the first screen. Runs once with the LVGL lock held, before the first frame. */
typedef void (*display_build_fn)(void);

/* Runs on the LVGL task once per frame, after its last area has been handed to the panel. Keep it short. */
typedef void (*display_frame_fn)(void);

/* Brings up the CH422G, the RGB panel and LVGL, calls `build` to fill the first screen, and waits for the first
 * frame. `on_frame` may be NULL. The screen is the panel in landscape, 1024 by 600.
 * Returns ESP_ERR_TIMEOUT when the first frame did not reach the panel in time. */
esp_err_t display_start(display_build_fn build, display_frame_fn on_frame);

/* Frames flushed to the panel since boot. Any task may read it. */
uint32_t display_frame_count(void);

/* LVGL's lock, for any task but the LVGL task itself. A negative timeout waits for good. */
bool display_lock(int32_t timeout_ms);
void display_unlock(void);

#ifdef __cplusplus
}
#endif
