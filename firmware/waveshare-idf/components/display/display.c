/* Adapted from OpenTouchDeck (github.com/Duresa7/OpenTouchDeck), firmware/components/display/display.c at commit
 * 082fa040. Licensed under the Apache License 2.0: see firmware/waveshare-idf/LICENSE-OpenTouchDeck.
 * Changed: landscape only; the screenshot, perf-tools, copy-debt and rotation code is removed; LVGL's clock always
 * comes from esp_timer (OpenTouchDeck's CONFIG_TD_LV_TICK_CB default); the LVGL task runs on core 1, away from the
 * Bluetooth controller and host on core 0; a per-frame hook and lock wrappers are added. */

#include "display.h"
#include "display_priv.h"
#include <stdatomic.h>
#include "board.h"
#include "board_pins.h"
#include "esp_check.h"
#include "esp_lcd_panel_ops.h"
#include "esp_log.h"
#include "esp_lv_adapter.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "lvgl.h"

#define LVGL_TASK_STACK (12 * 1024)
/* Espressif's LCD FAQ says to run the LVGL task on the core that created the panel, so the bounce buffer
 * interrupt and the renderer do not fight over PSRAM. app_main runs on core 1 here (sdkconfig.defaults), which keeps
 * both off core 0, where the Bluetooth controller and the NimBLE host run. */
#define LVGL_TASK_CORE 1
#define FIRST_FRAME_TIMEOUT_MS 1500
/* The adapter starts its tick timer with a period of tick_period_ms * 1000 microseconds in 32 bits, so this is the
 * longest it takes, about 71.6 minutes. */
#define ADAPTER_TICK_PERIOD_MAX_MS (UINT32_MAX / 1000)

static const char *TAG = "display";

static struct {
    lv_display_t *lv;
    atomic_uint frames;
    SemaphoreHandle_t first_frame;
    display_frame_fn on_frame;
} s;

/* Runs on the LVGL task after the adapter's flush callback returned. The last flush of a refresh
 * hands the whole back buffer to the panel, so each such event is one frame. */
static void on_flush_finish(lv_event_t *e)
{
    (void)e;
    if (!lv_display_flush_is_last(s.lv)) {
        return;
    }
    if (atomic_fetch_add(&s.frames, 1) == 0) {
        ESP_LOGI(TAG, "first frame");
        xSemaphoreGive(s.first_frame);
    }
    if (s.on_frame != NULL) {
        s.on_frame();
    }
}

/* LVGL's millisecond clock. It wraps after 49.7 days like LVGL's own counter, which lv_tick_diff allows for. */
static uint32_t lv_tick_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

uint32_t display_frame_count(void)
{
    return atomic_load(&s.frames);
}

bool display_lock(int32_t timeout_ms)
{
    return esp_lv_adapter_lock(timeout_ms) == ESP_OK;
}

void display_unlock(void)
{
    esp_lv_adapter_unlock();
}

esp_err_t display_start(display_build_fn build, display_frame_fn on_frame)
{
    s.on_frame = on_frame;
    s.first_frame = xSemaphoreCreateBinary();
    ESP_RETURN_ON_FALSE(s.first_frame != NULL, ESP_ERR_NO_MEM, TAG, "semaphore");

    const esp_lv_adapter_rotation_t rotation = ESP_LV_ADAPTER_ROTATE_0;
    const esp_lv_adapter_tear_avoid_mode_t tear_mode = ESP_LV_ADAPTER_TEAR_AVOID_MODE_DEFAULT_RGB;
    const size_t fbs = esp_lv_adapter_get_required_frame_buffer_count(tear_mode, rotation);

    esp_lcd_panel_handle_t panel = NULL;
    ESP_RETURN_ON_ERROR(panel_rgb_create(fbs, &panel), TAG, "rgb panel");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_init(panel), TAG, "panel init");

    /* Without the expander the backlight stays off, but the panel still works. */
    const esp_err_t board_err = board_init();
    if (board_err != ESP_OK) {
        ESP_LOGE(TAG, "board init failed, the backlight may stay off: %s", esp_err_to_name(board_err));
    }

    esp_lv_adapter_config_t adapter = ESP_LV_ADAPTER_DEFAULT_CONFIG();
    adapter.task_stack_size = LVGL_TASK_STACK;
    adapter.stack_in_psram = true;
    adapter.task_core_id = LVGL_TASK_CORE;
    /* LVGL reads its clock from lv_tick_ms, so the timer that would call lv_tick_inc every millisecond waits its
     * longest period instead, and the lv_tick_inc it then makes changes nothing LVGL reads. */
    adapter.tick_period_ms = ADAPTER_TICK_PERIOD_MAX_MS;
    ESP_RETURN_ON_ERROR(esp_lv_adapter_init(&adapter), TAG, "adapter init");
    /* esp_lv_adapter_init ran lv_init, which clears the tick callback. */
    lv_tick_set_cb(lv_tick_ms);

    esp_lv_adapter_display_config_t config =
        ESP_LV_ADAPTER_DISPLAY_RGB_DEFAULT_CONFIG(panel, NULL, TD_LCD_H_RES, TD_LCD_V_RES, rotation);
    config.profile.use_psram = true;
    s.lv = esp_lv_adapter_register_display(&config);
    ESP_RETURN_ON_FALSE(s.lv != NULL, ESP_FAIL, TAG, "register display");

    ESP_RETURN_ON_ERROR(esp_lv_adapter_lock(-1), TAG, "adapter lock");
    lv_display_add_event_cb(s.lv, on_flush_finish, LV_EVENT_FLUSH_FINISH, NULL);
    if (build != NULL) {
        build();
    }
    esp_lv_adapter_unlock();

    ESP_RETURN_ON_ERROR(esp_lv_adapter_start(), TAG, "adapter start");

    esp_err_t result = board_err;
    if (xSemaphoreTake(s.first_frame, pdMS_TO_TICKS(FIRST_FRAME_TIMEOUT_MS)) != pdTRUE) {
        ESP_LOGE(TAG, "no frame reached the panel within %d ms", FIRST_FRAME_TIMEOUT_MS);
        result = ESP_ERR_TIMEOUT;
    }
    return result;
}
