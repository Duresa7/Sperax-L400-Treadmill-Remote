/* See measure.h. Built only with CONFIG_L400_MEASURE. The Arduino build's L400_MEASURE code in
 * firmware/waveshare-remote/src/main.cpp prints the same lines the same way; keep the two in step.
 *
 * Times are esp_timer's, the clock millis() reads in the Arduino build too. It starts during app startup, after the
 * ROM, the second-stage bootloader and PSRAM init. The LVGL-task hooks only record; the app loop prints, so printing
 * never delays a frame.
 */
#include "measure.h"
#include <inttypes.h>
#include <stdatomic.h>
#include <stdio.h>
#include "esp_heap_caps.h"
#include "esp_image_format.h"
#include "esp_ota_ops.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "touch.h"

#define STATUS_EVERY_MS 10000

static atomic_bool s_ui_built;
static atomic_uint s_first_frame_ms; /* 0 until the first frame that shows the main screen */
static atomic_uint s_touch_us;       /* the latest touch-to-display time not printed yet, 0 for none */
/* App task only. */
static uint32_t s_boot_id;
static uint32_t s_display_ms, s_ble_ms, s_found_ms, s_connected_ms, s_connects, s_app_size;
static uint32_t s_last_status_ms;
static bool s_first_status_printed;

/* LVGL task only. */
static bool s_was_pressed;
static int64_t s_press_us;   /* when the poll first saw the current press */
static bool s_armed;         /* a button press is waiting for its frame */
static int64_t s_armed_from; /* ...and the press time it counts from */

static uint32_t ms_now(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

static void prefix(const char *event)
{
    printf("MEASURE build=idf boot=%08" PRIx32 " event=%s", s_boot_id, event);
}

static uint32_t app_size(void)
{
    const esp_partition_t *part = esp_ota_get_running_partition();
    if (part == NULL) {
        return 0;
    }
    const esp_partition_pos_t pos = { .offset = part->address, .size = part->size };
    esp_image_metadata_t meta;
    return esp_image_get_metadata(&pos, &meta) == ESP_OK ? meta.image_len : 0;
}

static void print_status(uint32_t now_ms)
{
    s_last_status_ms = now_ms;
    prefix("status");
    printf(" t_ms=%" PRIu32 " first_frame_ms=%" PRIu32 " display_ms=%" PRIu32 " ble_ms=%" PRIu32
           " connected_ms=%" PRIu32 " app_size=%" PRIu32,
           now_ms, (uint32_t)atomic_load(&s_first_frame_ms), s_display_ms, s_ble_ms, s_connected_ms, s_app_size);
    printf(" internal_free=%u internal_min=%u internal_largest=%u dma_free=%u dma_min=%u psram_free=%u",
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_DMA), (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_DMA),
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
    printf(" touch_poll_ms=%d refr_period_ms=%d\n", TOUCH_POLL_MS, LV_DEF_REFR_PERIOD);
}

void measure_start(void)
{
    s_boot_id = esp_random();
}

void measure_stage(const char *name)
{
    const uint32_t now = ms_now();
    if (name[0] == 'd') {
        s_display_ms = now;
    } else {
        s_ble_ms = now;
    }
}

void measure_ui_built(void)
{
    atomic_store(&s_ui_built, true);
}

void measure_found(uint32_t now_ms)
{
    s_found_ms = now_ms;
}

void measure_connected(uint32_t now_ms)
{
    s_connects++;
    if (s_connected_ms == 0) {
        s_connected_ms = now_ms;
    }
    prefix("connect");
    printf(" found_ms=%" PRIu32 " connected_ms=%" PRIu32 " connect_ms=%" PRIu32 " count=%" PRIu32 "\n", s_found_ms,
           now_ms, now_ms - s_found_ms, s_connects);
    print_status(now_ms);
}

void measure_poll(uint32_t now_ms)
{
    const uint32_t touch = atomic_exchange(&s_touch_us, 0);
    if (touch != 0) {
        prefix("touch");
        printf(" touch_us=%" PRIu32 "\n", touch);
    }
    if (!s_first_status_printed && atomic_load(&s_first_frame_ms) != 0) {
        s_first_status_printed = true;
        s_app_size = app_size();
        print_status(now_ms);
    } else if (now_ms - s_last_status_ms >= STATUS_EVERY_MS) {
        print_status(now_ms);
    }
}

void measure_on_frame(void)
{
    const int64_t now = esp_timer_get_time();
    if (atomic_load(&s_ui_built) && atomic_load(&s_first_frame_ms) == 0) {
        const uint32_t ms = (uint32_t)(now / 1000);
        atomic_store(&s_first_frame_ms, ms != 0 ? ms : 1);
    }
    if (s_armed) {
        s_armed = false;
        const int64_t us = now - s_armed_from;
        atomic_store(&s_touch_us, us > 0 ? (uint32_t)us : 1);
    }
}

void measure_on_touch_sample(bool pressed)
{
    if (pressed && !s_was_pressed) {
        s_press_us = esp_timer_get_time();
    }
    s_was_pressed = pressed;
}

void measure_on_button_pressed(lv_event_t *e)
{
    (void)e;
    s_armed = true;
    s_armed_from = s_press_us;
}
