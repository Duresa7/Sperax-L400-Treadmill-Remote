/* The main screen, ported to LVGL 9 from firmware/waveshare-remote/src/main.cpp (buildUi, updateUi): the same
 * layout, colours, fonts and texts.
 *
 * STOP is the biggest button and is always visible. START, SPEED -/+ (hold to repeat), live speed / target / time /
 * distance. If the link drops while the belt runs, a red warning covers the readout and leaves STOP visible.
 *
 * Touch callbacks run on the LVGL task and only queue requests; the app task takes them with ui_take_input().
 */
#pragma once

#include <stdint.h>
#include "remote.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Builds the screen. A display_build_fn: runs once with the LVGL lock held. */
void ui_build(void);

/* The requests queued since the last call. */
remote_input_t ui_take_input(void);

/* Pushes the remote's state to the screen, at most every 150 ms. Takes the LVGL lock. */
void ui_update(const remote_t *r, uint32_t now_ms);

#ifdef __cplusplus
}
#endif
