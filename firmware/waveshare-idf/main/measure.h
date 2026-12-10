/* Measurement mode (CONFIG_L400_MEASURE, see docs/firmware-measurements.md): prints MEASURE lines to the serial port
 * so this build and the Arduino one (built with -DL400_MEASURE=1) can be compared on the same board.
 *
 * Every line starts "MEASURE build=<arduino|idf> boot=<random id per boot> event=<kind>":
 *   event=status  t_ms first_frame_ms display_ms ble_ms connected_ms app_size internal_free internal_min
 *                 internal_largest dma_free dma_min psram_free touch_poll_ms refr_period_ms
 *                 After the first frame, after each connect and every 10 s. It repeats everything measured at boot,
 *                 because a reset drops the USB serial port and the lines printed during boot may never reach the
 *                 terminal. A 0 means "not yet".
 *   event=connect found_ms connected_ms connect_ms count
 *                 Each connect: when the scan found the treadmill, when the connect sequence finished (ms since boot)
 *                 and the difference.
 *   event=touch   touch_us
 *                 From the touch poll that first saw a press on a button to the end of the first frame drawn after
 *                 it, which shows the button pressed.
 *
 * Off (the default), every call below compiles to nothing and the hooks are NULL.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "sdkconfig.h"

#ifdef __cplusplus
extern "C" {
#endif

#if CONFIG_L400_MEASURE
#include "lvgl.h"

void measure_start(void);
/* "display" or "ble": when that part of the boot finished. */
void measure_stage(const char *name);
void measure_ui_built(void);
void measure_found(uint32_t now_ms);
void measure_connected(uint32_t now_ms);
/* Called by the app loop: prints what the hooks recorded, and the status line when it is due. */
void measure_poll(uint32_t now_ms);

/* LVGL task. */
void measure_on_frame(void);
void measure_on_touch_sample(bool pressed);
void measure_on_button_pressed(lv_event_t *e);

#define MEASURE_FRAME_HOOK measure_on_frame
#define MEASURE_TOUCH_HOOK measure_on_touch_sample
#else
static inline void measure_start(void) {}
static inline void measure_stage(const char *name)
{
    (void)name;
}
static inline void measure_ui_built(void) {}
static inline void measure_found(uint32_t now_ms)
{
    (void)now_ms;
}
static inline void measure_connected(uint32_t now_ms)
{
    (void)now_ms;
}
static inline void measure_poll(uint32_t now_ms)
{
    (void)now_ms;
}

#define MEASURE_FRAME_HOOK NULL
#define MEASURE_TOUCH_HOOK NULL
#endif

#ifdef __cplusplus
}
#endif
