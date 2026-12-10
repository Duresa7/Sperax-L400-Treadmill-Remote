/* Adapted from OpenTouchDeck (github.com/Duresa7/OpenTouchDeck), firmware/components/touch/include/touch.h at commit
 * 082fa040. Licensed under the Apache License 2.0: see firmware/waveshare-idf/LICENSE-OpenTouchDeck.
 * Changed: only touch_start is kept, with a per-sample hook; no injection, hold, recovery or console commands. */

#pragma once

#include <stdbool.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* How often LVGL polls the GT911, in milliseconds (OpenTouchDeck's TD_TOUCH_STEP_MS). */
#define TOUCH_POLL_MS 10

/* Runs on the LVGL task for every poll, with whether a finger is down, before LVGL acts on it. Keep it short. */
typedef void (*touch_sample_fn)(bool pressed);

/*
 * Starts the GT911 on the board's I2C bus at address 0x5D and registers the LVGL pointer device. Call it after
 * display_start(), which brings up LVGL. Fails when the controller does not answer or LVGL has no display.
 * `on_sample` may be NULL.
 */
esp_err_t touch_start(touch_sample_fn on_sample);

#ifdef __cplusplus
}
#endif
