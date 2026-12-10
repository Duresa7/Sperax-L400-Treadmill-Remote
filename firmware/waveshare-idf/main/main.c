/* L400 walking pad BLE remote - Waveshare ESP32-S3-Touch-LCD-5B (5" 1024x600 touch), ESP-IDF prototype (issue #11).
 *
 * The same remote as firmware/waveshare-remote, the Arduino build, which stays the default and is the spec for this
 * one: on ESP-IDF 6.1 with LVGL 9 and the native NimBLE host, and with the board, display and touch bring-up from
 * OpenTouchDeck (components/, Apache License 2.0).
 *   START = 07, STOP = 08 01, SET SPEED = 02 <u16 LE, 0.01 mph on the L400>
 * Request Control (00) is sent once after connecting, exactly like the verified PC sequence:
 * the L400 answers "failed" (04) but then obeys START. Without it, START is not acted on.
 *
 * Screen: STOP is the biggest button and is always visible. START, SPEED -/+ (hold to repeat), live speed / target /
 * time / distance. If the link drops while the belt runs, a red warning covers the readout; the remote reconnects and
 * immediately sends STOP. Speed is clamped to the range the treadmill reports in Supported Speed Range (0x2AD4);
 * the L400's 0.6-3.8 mph is the fallback if that read fails.
 *
 * Threads: LVGL runs in its own task (components/display, core 1). Touch callbacks only queue requests. NimBLE's host
 * task (core 0) only queues what the treadmill sends. The loop below (app_main, core 1) applies those, does all BLE
 * work and pushes state to the screen under the LVGL lock.
 *
 * Serial (USB) also accepts: g=start  s=stop  +  -
 * and the line "id", which prints the identity line "L400-REMOTE <version> waveshare-5b".
 */
#include <stdio.h>
#include <unistd.h>
#include "central.h"
#include "display.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "esp_app_desc.h"
#include "esp_ota_ops.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "measure.h"
#include "nvs_flash.h"
#include "remote.h"
#include "serial_link.h"
#include "touch.h"
#include "ui.h"

#define NAME_PREFIX "SPERAX_L400"
#define BOARD_ID "waveshare-5b"
/* NimBLE scans in its own task, in 1.5 s windows that the loop restarts. */
#define SCAN_WINDOW_MS 1500
#define CONNECT_RETRY_MS 500
#define CONNECT_TIMEOUT_MS 5000
#define LOOP_MS 5

static remote_t s_remote;
static uint32_t s_link; /* the central_link() the remote's state follows, 0 for none */
static uint32_t s_next_scan_ms;
static serial_link_t s_serial;
static serial_link_env_t s_serial_env;
static bool s_serial_ok;
static char s_elf_sha[65];

static uint32_t millis(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

static const char *version(void)
{
    return esp_app_get_description()->version;
}

/* ---------------- Serial: commands, identity, OpenTouchDeck probe ---------------- */

/* Tools that look for this firmware on a serial port match "L400-REMOTE " at the start of a line. */
static void print_identity(void *ctx)
{
    (void)ctx;
    printf("L400-REMOTE %s %s\n", version(), BOARD_ID);
}

static void serial_send(void *ctx, const uint8_t *data, size_t len)
{
    (void)ctx;
    /* What printf buffered goes first. Then one write past the buffer: the USB-Serial/JTAG console holds its lock for
     * the whole of it, so a log line can't land inside the frame, and with LF line endings no byte is changed. */
    fflush(stdout);
    if (write(fileno(stdout), data, len) < 0) {
        return; /* no host on the port */
    }
}

static void serial_start(void)
{
    usb_serial_jtag_driver_config_t config = { .tx_buffer_size = 1024, .rx_buffer_size = 512 };
    s_serial_ok = usb_serial_jtag_driver_install(&config) == ESP_OK;
    if (s_serial_ok) {
        usb_serial_jtag_vfs_use_driver();
    }
    esp_app_get_elf_sha256(s_elf_sha, sizeof s_elf_sha);
    const esp_partition_t *part = esp_ota_get_running_partition();
    s_serial_env = (serial_link_env_t){
        .version = version(),
        .board = BOARD_ID,
        .elf_sha256 = s_elf_sha,
        .running_partition = part != NULL ? part->label : "",
        .print_identity = print_identity,
        .send = serial_send,
    };
    serial_link_init(&s_serial);
}

/* Everything waiting on the serial port, read every loop. */
static serial_cmds_t serial_poll(uint32_t now)
{
    serial_cmds_t cmds = { 0 };
    uint8_t buf[256];
    const int n = s_serial_ok ? usb_serial_jtag_read_bytes(buf, sizeof buf, 0) : 0;
    serial_link_feed(&s_serial, &s_serial_env, buf, n > 0 ? (size_t)n : 0, now, &cmds);
    return cmds;
}

/* ---------------- BLE ---------------- */

static bool cp_write(const uint8_t *payload, size_t len)
{
    return central_write(CENTRAL_CHR_CP, payload, len);
}

static void apply_event(const central_event_t *ev, uint32_t now)
{
    switch (ev->kind) {
    case CENTRAL_EV_CP:
        remote_on_cp(&s_remote, ev->data, ev->len, now);
        break;
    case CENTRAL_EV_DATA:
        remote_on_data(&s_remote, ev->data, ev->len);
        break;
    case CENTRAL_EV_STATUS:
        remote_on_status(&s_remote, ev->data, ev->len);
        break;
    case CENTRAL_EV_DISCONNECT:
        remote_on_disconnect(&s_remote, ev->reason);
        s_link = 0;
        break;
    }
}

static void drain_events(uint32_t now)
{
    central_event_t ev;
    while (central_take_event(&ev)) {
        if (s_link != 0 && ev.link == s_link) {
            apply_event(&ev, now);
        }
    }
    /* The link is gone. Its disconnect event is queued before the link reads as gone, so it is here now, unless the
     * queue had no room for it. */
    if (s_link != 0 && central_link() != s_link) {
        while (central_take_event(&ev)) {
            if (s_link != 0 && ev.link == s_link) {
                apply_event(&ev, now);
            }
        }
        if (s_link != 0) {
            remote_on_disconnect(&s_remote, -1);
            s_link = 0;
        }
    }
}

/* connectTreadmill: the order of the verified Arduino sequence. */
static bool connect_treadmill(const ble_addr_t *addr, const char *name)
{
    char addr_str[18];
    central_addr_str(addr, addr_str);
    printf("Found %s (%s), connecting...\n", name, addr_str);

    if (!central_connect(addr, CONNECT_TIMEOUT_MS)) {
        printf("connect failed\n");
        return false;
    }
    s_link = central_link();

    /* Indications must be on before CP writes. */
    if (!central_discover() || !central_has(CENTRAL_CHR_CP) || !central_subscribe(CENTRAL_CHR_CP, false)) {
        printf("no FTMS control point?\n");
        central_disconnect();
        return false;
    }
    if (central_has(CENTRAL_CHR_DATA)) {
        central_subscribe(CENTRAL_CHR_DATA, true);
    }
    if (central_has(CENTRAL_CHR_STATUS)) {
        central_subscribe(CENTRAL_CHR_STATUS, true);
    }
    uint8_t v[CENTRAL_EV_MAX_DATA];
    /* Learn whether the belt is already active (Training Status 0x01 = Idle). */
    if (central_has(CENTRAL_CHR_TRAINING)) {
        const int n = central_read(CENTRAL_CHR_TRAINING, v, sizeof v);
        if (n > 0) {
            remote_on_training_status(&s_remote, v, (size_t)n);
        }
    }
    /* Supported Speed Range: read only. */
    if (central_has(CENTRAL_CHR_SPEED_RANGE)) {
        const int n = central_read(CENTRAL_CHR_SPEED_RANGE, v, sizeof v);
        remote_apply_speed_range(&s_remote, n > 0 ? v : NULL, n > 0 ? (size_t)n : 0);
    } else {
        remote_apply_speed_range(&s_remote, NULL, 0);
    }
    /* Take control the way the PC did (the L400 replies 80 00 04 but needs this before START). */
    static const uint8_t request_control[] = { 0x00 };
    central_write(CENTRAL_CHR_CP, request_control, sizeof request_control);
    vTaskDelay(pdMS_TO_TICKS(100));
    s_remote.connected = true;
    printf("Connected.\n");
    return true;
}

/* searchStep: called by the loop while disconnected. Keeps the scan running, and connects once the scan has seen the
 * treadmill. Returns true when it connected. */
static bool search_step(uint32_t now)
{
    ble_addr_t addr;
    char name[32];
    if (central_take_hit(&addr, name, sizeof name)) {
        central_scan_stop(); /* a stopped scan reports nothing more */
        measure_found(now);
        if (connect_treadmill(&addr, name)) {
            return true;
        }
        s_next_scan_ms = millis() + CONNECT_RETRY_MS;
        return false;
    }
    if (central_scanning() || (int32_t)(now - s_next_scan_ms) < 0) {
        return false;
    }
    static uint32_t last_log = 0;
    const uint32_t seen = central_take_seen();
    if (now - last_log > 10000) {
        last_log = now;
        printf("Searching for %s... (%u BLE devices seen)\n", NAME_PREFIX, (unsigned)seen);
    }
    if (!central_scan_start(NAME_PREFIX, SCAN_WINDOW_MS)) {
        s_next_scan_ms = now + 100; /* the BLE stack isn't ready yet */
    }
    return false;
}

/* ---------------- Setup / loop ---------------- */

static void loop_once(void)
{
    const uint32_t now = millis();
    drain_events(now);
    const serial_cmds_t serial = serial_poll(now);
    const remote_input_t touch = ui_take_input();
    const remote_input_t in = {
        .stop = touch.stop || serial.stop,
        .start = touch.start || serial.start,
        .steps = touch.steps + serial.steps,
    };
    measure_poll(now);

    if (!s_remote.connected) {
        remote_step_offline(&s_remote, &in, now);
        ui_update(&s_remote, now);
        if (search_step(now)) {
            measure_connected(millis());
            remote_on_reconnected(&s_remote);
        }
        return;
    }

    remote_step(&s_remote, &in, now);
    ui_update(&s_remote, now);
}

static void nvs_start(void)
{
    /* NVS keeps the radio's PHY calibration. */
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        err = nvs_flash_init();
    }
    if (err != ESP_OK) {
        printf("!! NVS init failed (%s)\n", esp_err_to_name(err));
    }
}

void app_main(void)
{
    serial_start();
    printf("\n");
    print_identity(NULL);
    measure_start();

    remote_init(&s_remote, cp_write);
    esp_err_t err = display_start(ui_build, MEASURE_FRAME_HOOK);
    if (err != ESP_OK) {
        printf("!! display init failed (%s)\n", esp_err_to_name(err));
    }
    err = touch_start(MEASURE_TOUCH_HOOK);
    if (err != ESP_OK) {
        printf("!! touch init failed (%s)\n", esp_err_to_name(err));
    }
    measure_stage("display");

    nvs_start();
    err = central_init();
    if (err != ESP_OK) {
        printf("!! Bluetooth init failed (%s)\n", esp_err_to_name(err));
    }
    measure_stage("ble");

    for (;;) {
        loop_once();
        vTaskDelay(pdMS_TO_TICKS(LOOP_MS));
    }
}
