/* Adapted from OpenTouchDeck (github.com/Duresa7/OpenTouchDeck), firmware/components/touch/touch.c at commit 082fa040,
 * with the held-press rule from firmware/components/td_touch_core/touch_hold.c. Licensed under the Apache License 2.0:
 * see firmware/waveshare-idf/LICENSE-OpenTouchDeck.
 * Changed: kept the GT911 bring-up (reset to address 0x5D through the CH422G, probe, driver) and the one-transfer
 * status poll; removed injection, holds, the recovery watcher, the idle gate, statistics and the console commands;
 * landscape only; a per-sample hook for the measurement mode. */

#include "touch.h"
#include <stdatomic.h>
#include "board.h"
#include "board_pins.h"
#include "ch422g.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_check.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_touch.h"
#include "esp_lcd_touch_gt911.h"
#include "esp_log.h"
#include "esp_lv_adapter.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lvgl.h"

#define GT911_STATUS_REG 0x814E
#define GT911_STATUS_REPORT_READY 0x80

#define I2C_TIMEOUT_MS 50
#define PROBE_ATTEMPTS 5
#define PROBE_RETRY_MS 50
#define RESET_HOLD_MS 10
#define ADDRESS_LATCH_MS 50
#define CONFIG_LOAD_MS 100
#define LOCK_TIMEOUT_MS 3000
/* Failed polls in a row that lift a held press, so a dead bus cannot hold a finger down for good. */
#define MAX_ERROR_RUN 5

static const char *TAG = "touch";

typedef enum {
    POLL_IDLE,
    POLL_REPORT,
    POLL_ERROR,
} poll_t;

typedef struct {
    uint16_t x;
    uint16_t y;
    bool pressed;
} sample_t;

/* Only the LVGL task touches these once touch_start has returned. */
static struct {
    atomic_bool ready;
    uint8_t address;
    esp_lcd_panel_io_handle_t io;
    esp_lcd_touch_handle_t tp;
    sample_t held;
    unsigned error_run;
    touch_sample_fn on_sample;
} s;

static uint16_t clamp_axis(uint16_t v, uint16_t size)
{
    return v < size ? v : (uint16_t)(size - 1);
}

/* One status read tells a fresh report from a poll that found nothing new. The driver would read the same byte
 * and clear it, so a poll with no report skips the driver and costs one transfer. */
static poll_t poll_controller(sample_t *report)
{
    uint8_t status = 0;
    if (esp_lcd_panel_io_rx_param(s.io, GT911_STATUS_REG, &status, 1) != ESP_OK) {
        return POLL_ERROR;
    }
    if ((status & GT911_STATUS_REPORT_READY) == 0) {
        return POLL_IDLE;
    }

    esp_lcd_touch_point_data_t point;
    uint8_t count = 0;
    if (esp_lcd_touch_read_data(s.tp) != ESP_OK || esp_lcd_touch_get_data(s.tp, &point, &count, 1) != ESP_OK) {
        return POLL_ERROR;
    }
    *report = (sample_t){
        .x = clamp_axis(point.x, TD_LCD_H_RES),
        .y = clamp_axis(point.y, TD_LCD_V_RES),
        .pressed = count > 0,
    };
    return POLL_REPORT;
}

/* A report sets the held sample, a release keeps the last point, and an idle poll keeps the press: the GT911 only
 * reports when something changed. */
static void held_poll(poll_t poll, sample_t report)
{
    if (poll != POLL_ERROR) {
        s.error_run = 0;
    } else if (s.error_run < MAX_ERROR_RUN) {
        s.error_run++;
    }

    if (poll == POLL_REPORT) {
        if (report.pressed) {
            s.held = report;
        } else {
            s.held.pressed = false;
        }
    } else if (s.error_run >= MAX_ERROR_RUN) {
        s.held.pressed = false;
    }
}

static void read_cb(lv_indev_t *indev, lv_indev_data_t *data)
{
    (void)indev;
    sample_t report = { 0 };
    held_poll(poll_controller(&report), report);
    if (s.on_sample != NULL) {
        s.on_sample(s.held.pressed);
    }
    data->point.x = s.held.x;
    data->point.y = s.held.y;
    data->state = s.held.pressed ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;
}

/* GPIO4 is both the GT911 interrupt line and its address select. Holding it low while TP_RST releases picks 0x5D.
 * It floats afterwards, because the controller drives that line itself once it runs and polled mode never uses it.
 * The board already claimed the pin with gpio_config, and a second gpio_config on it logs a conflict warning, so this
 * only changes its direction. */
static esp_err_t reset_to_address_5d(void)
{
    ESP_RETURN_ON_ERROR(gpio_set_direction(TD_TOUCH_PIN_INT, GPIO_MODE_OUTPUT), TAG, "int pin as output");
    ESP_RETURN_ON_ERROR(gpio_set_level(TD_TOUCH_PIN_INT, 0), TAG, "int pin low");
    ESP_RETURN_ON_ERROR(ch422g_touch_reset(true), TAG, "assert touch reset");
    vTaskDelay(pdMS_TO_TICKS(RESET_HOLD_MS));
    ESP_RETURN_ON_ERROR(ch422g_touch_reset(false), TAG, "release touch reset");
    vTaskDelay(pdMS_TO_TICKS(ADDRESS_LATCH_MS));

    ESP_RETURN_ON_ERROR(gpio_set_direction(TD_TOUCH_PIN_INT, GPIO_MODE_INPUT), TAG, "int pin as input");
    vTaskDelay(pdMS_TO_TICKS(CONFIG_LOAD_MS));
    return ESP_OK;
}

static esp_err_t find_address(i2c_master_bus_handle_t bus, uint8_t *address)
{
    static const uint8_t candidates[] = { ESP_LCD_TOUCH_IO_I2C_GT911_ADDRESS,
                                          ESP_LCD_TOUCH_IO_I2C_GT911_ADDRESS_BACKUP };
    for (int attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
        for (size_t i = 0; i < sizeof candidates; i++) {
            if (i2c_master_probe(bus, candidates[i], I2C_TIMEOUT_MS) == ESP_OK) {
                *address = candidates[i];
                return ESP_OK;
            }
        }
        vTaskDelay(pdMS_TO_TICKS(PROBE_RETRY_MS));
    }
    return ESP_ERR_NOT_FOUND;
}

static esp_err_t start_driver(i2c_master_bus_handle_t bus, uint8_t address)
{
    esp_lcd_panel_io_i2c_config_t io_config = ESP_LCD_TOUCH_IO_I2C_GT911_CONFIG();
    io_config.dev_addr = address;
    io_config.scl_speed_hz = TD_I2C_HZ;
    io_config.transaction_timeout_ms = I2C_TIMEOUT_MS;
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_i2c(bus, &io_config, &s.io), TAG, "panel io");

    /* Given both pins the driver runs its own reset and address select, which would fight the CH422G reset. */
    const esp_lcd_touch_config_t config = {
        .x_max = TD_LCD_H_RES,
        .y_max = TD_LCD_V_RES,
        .rst_gpio_num = GPIO_NUM_NC,
        .int_gpio_num = GPIO_NUM_NC,
    };
    return esp_lcd_touch_new_i2c_gt911(s.io, &config, &s.tp);
}

static esp_err_t register_pointer_device(void)
{
    ESP_RETURN_ON_ERROR(esp_lv_adapter_lock(LOCK_TIMEOUT_MS), TAG, "adapter lock");
    esp_err_t err = ESP_ERR_INVALID_STATE;
    lv_display_t *disp = lv_display_get_default();
    if (disp != NULL) {
        lv_indev_t *indev = lv_indev_create();
        err = indev != NULL ? ESP_OK : ESP_ERR_NO_MEM;
        if (indev != NULL) {
            lv_indev_set_type(indev, LV_INDEV_TYPE_POINTER);
            lv_indev_set_read_cb(indev, read_cb);
            lv_indev_set_display(indev, disp);
            lv_timer_set_period(lv_indev_get_read_timer(indev), TOUCH_POLL_MS);
        }
    }
    esp_lv_adapter_unlock();
    return err;
}

esp_err_t touch_start(touch_sample_fn on_sample)
{
    if (atomic_load(&s.ready)) {
        return ESP_OK;
    }
    s.on_sample = on_sample;
    ESP_RETURN_ON_ERROR(board_init(), TAG, "board");
    i2c_master_bus_handle_t bus = board_i2c_bus();
    ESP_RETURN_ON_FALSE(bus != NULL, ESP_ERR_INVALID_STATE, TAG, "no i2c bus");

    ESP_RETURN_ON_ERROR(reset_to_address_5d(), TAG, "reset");
    esp_err_t err = find_address(bus, &s.address);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "GT911 did not answer at 0x%02X or 0x%02X", ESP_LCD_TOUCH_IO_I2C_GT911_ADDRESS,
                 ESP_LCD_TOUCH_IO_I2C_GT911_ADDRESS_BACKUP);
        return err;
    }
    ESP_LOGI(TAG, "GT911 answered at 0x%02X", s.address);

    ESP_RETURN_ON_ERROR(start_driver(bus, s.address), TAG, "driver");
    ESP_RETURN_ON_ERROR(register_pointer_device(), TAG, "pointer device");
    atomic_store(&s.ready, true);
    return ESP_OK;
}
