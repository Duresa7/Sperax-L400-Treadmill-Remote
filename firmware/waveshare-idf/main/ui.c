/* See ui.h. Ported from buildUi() and updateUi() in firmware/waveshare-remote/src/main.cpp, LVGL 8 to 9. */
#include "ui.h"
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "display.h"
#include "lvgl.h"
#include "measure.h"

static lv_color_t C_BG, C_PANEL, C_DIM, C_TEXT, C_GO, C_STOP, C_STEP, C_WARN, C_OK, C_LOST;

static lv_obj_t *ui_status, *ui_speed_cap, *ui_speed, *ui_target, *ui_time, *ui_dist, *ui_start, *ui_start_lbl,
    *ui_banner, *ui_range_warn;

/* Requests from the touch screen (LVGL task -> app task). */
static atomic_bool req_stop, req_start;
static atomic_int req_steps;

static void init_colors(void)
{
    C_BG = lv_color_hex(0x0f1318);
    C_PANEL = lv_color_hex(0x1a2029);
    C_DIM = lv_color_hex(0x8a96a8);
    C_TEXT = lv_color_hex(0xf1f4f8);
    C_GO = lv_color_hex(0x16a34a);
    C_STOP = lv_color_hex(0xdc2626);
    C_STEP = lv_color_hex(0x2563eb);
    C_WARN = lv_color_hex(0xf59e0b);
    C_OK = lv_color_hex(0x4ade80);
    C_LOST = lv_color_hex(0x991b1b);
}

static lv_obj_t *label(lv_obj_t *parent, const char *txt, const lv_font_t *f, lv_color_t c)
{
    lv_obj_t *l = lv_label_create(parent);
    lv_label_set_text(l, txt);
    lv_obj_set_style_text_font(l, f, 0);
    lv_obj_set_style_text_color(l, c, 0);
    return l;
}

static lv_obj_t *button(int x, int y, int w, int h, lv_color_t c, const char *txt, lv_event_cb_t cb, void *user,
                        lv_obj_t **lbl_out)
{
    lv_obj_t *b = lv_button_create(lv_screen_active());
    lv_obj_set_pos(b, x, y);
    lv_obj_set_size(b, w, h);
    lv_obj_set_style_radius(b, 20, 0);
    lv_obj_set_style_shadow_width(b, 0, 0);
    lv_obj_set_style_bg_color(b, c, 0);
    lv_obj_set_style_bg_color(b, lv_color_darken(c, LV_OPA_40), LV_STATE_PRESSED);
    lv_obj_set_style_bg_opa(b, LV_OPA_30, LV_STATE_DISABLED);
    lv_obj_t *l = label(b, txt, &lv_font_montserrat_48, lv_color_white());
    lv_obj_center(l);
    lv_obj_add_event_cb(b, cb, LV_EVENT_ALL, user);
#if CONFIG_L400_MEASURE
    /* A press that changes how a button looks starts a touch-to-display measurement. */
    lv_obj_add_event_cb(b, measure_on_button_pressed, LV_EVENT_PRESSED, NULL);
#endif
    if (lbl_out != NULL) {
        *lbl_out = l;
    }
    return b;
}

/* STOP fires on touch-down (fastest); START needs a full tap (press + release on the button). */
static void on_stop_ev(lv_event_t *e)
{
    if (lv_event_get_code(e) == LV_EVENT_PRESSED) {
        atomic_store(&req_stop, true);
    }
}

static void on_start_ev(lv_event_t *e)
{
    if (lv_event_get_code(e) == LV_EVENT_CLICKED) {
        atomic_store(&req_start, true);
    }
}

static void on_step_ev(lv_event_t *e)
{
    const lv_event_code_t c = lv_event_get_code(e);
    if (c == LV_EVENT_PRESSED || c == LV_EVENT_LONG_PRESSED_REPEAT) {
        atomic_fetch_add(&req_steps, (int)(intptr_t)lv_event_get_user_data(e));
    }
}

remote_input_t ui_take_input(void)
{
    return (remote_input_t){
        .stop = atomic_exchange(&req_stop, false),
        .start = atomic_exchange(&req_start, false),
        .steps = atomic_exchange(&req_steps, 0),
    };
}

void ui_build(void)
{
    init_colors();
    lv_obj_t *scr = lv_screen_active();
    lv_obj_set_scrollable(scr, false);
    lv_obj_set_style_bg_color(scr, C_BG, 0);

    lv_obj_t *hdr = lv_obj_create(scr);
    lv_obj_set_pos(hdr, 0, 0);
    lv_obj_set_size(hdr, 1024, 64);
    lv_obj_set_style_radius(hdr, 0, 0);
    lv_obj_set_style_border_width(hdr, 0, 0);
    lv_obj_set_style_bg_color(hdr, C_PANEL, 0);
    lv_obj_set_scrollable(hdr, false);
    lv_obj_align(label(hdr, "L400 Remote", &lv_font_montserrat_28, C_TEXT), LV_ALIGN_LEFT_MID, 8, 0);
    ui_status = label(hdr, "Searching for L400...", &lv_font_montserrat_24, C_WARN);
    lv_obj_align(ui_status, LV_ALIGN_RIGHT_MID, -8, 0);

    /* Left: readout + speed controls */
    ui_speed_cap = label(scr, "SPEED  mph", &lv_font_montserrat_20, C_DIM);
    lv_obj_set_pos(ui_speed_cap, 40, 88);
    ui_speed = label(scr, "--", &lv_font_montserrat_48, C_TEXT);
    lv_obj_set_style_transform_pivot_x(ui_speed, 0, 0);
    lv_obj_set_style_transform_pivot_y(ui_speed, 0, 0);
    lv_obj_set_style_transform_scale(ui_speed, 512, 0); /* 2x: the largest built-in font is 48 px */
    lv_obj_set_pos(ui_speed, 40, 116);

    button(40, 262, 170, 130, C_STEP, LV_SYMBOL_MINUS, on_step_ev, (void *)(intptr_t)-1, NULL);
    button(454, 262, 170, 130, C_STEP, LV_SYMBOL_PLUS, on_step_ev, (void *)(intptr_t)+1, NULL);
    lv_obj_t *t = label(scr, "TARGET", &lv_font_montserrat_20, C_DIM);
    lv_obj_align(t, LV_ALIGN_TOP_LEFT, 332 - 36, 276);
    ui_target = label(scr, "0.6", &lv_font_montserrat_48, C_TEXT);
    lv_obj_set_width(ui_target, 240);
    lv_obj_set_style_text_align(ui_target, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_pos(ui_target, 212, 314);

    lv_obj_set_pos(label(scr, "TIME", &lv_font_montserrat_20, C_DIM), 40, 430);
    ui_time = label(scr, "0:00", &lv_font_montserrat_48, C_TEXT);
    lv_obj_set_pos(ui_time, 40, 460);
    lv_obj_set_pos(label(scr, "DISTANCE", &lv_font_montserrat_20, C_DIM), 340, 430);
    ui_dist = label(scr, "0.00 mi", &lv_font_montserrat_48, C_TEXT);
    lv_obj_set_pos(ui_dist, 340, 460);

    /* Unusual speed range (not the L400's 60-380): speeds are shown as km/h, so ask for a check.
     * Kept left of x = 640 so it never covers START or STOP. */
    ui_range_warn = label(scr,
                          LV_SYMBOL_WARNING " Unusual speed range: shown as km/h.\n"
                                            "Check the treadmill's display. Please report it.",
                          &lv_font_montserrat_20, C_WARN);
    lv_obj_set_width(ui_range_warn, 600);
    lv_obj_set_pos(ui_range_warn, 40, 530);
    lv_obj_set_hidden(ui_range_warn, true);

    /* Right: START, and STOP as the biggest target on the screen */
    ui_start = button(664, 84, 336, 150, C_GO, "START", on_start_ev, NULL, &ui_start_lbl);
    button(664, 250, 336, 326, C_STOP, LV_SYMBOL_STOP "  STOP", on_stop_ev, NULL, NULL);

    /* Link lost mid-run: covers the readout, leaves STOP visible */
    ui_banner = lv_obj_create(scr);
    lv_obj_set_pos(ui_banner, 0, 64);
    lv_obj_set_size(ui_banner, 648, 536);
    lv_obj_set_style_radius(ui_banner, 0, 0);
    lv_obj_set_style_border_width(ui_banner, 0, 0);
    lv_obj_set_style_bg_color(ui_banner, C_LOST, 0);
    lv_obj_set_scrollable(ui_banner, false);
    lv_obj_align(label(ui_banner, LV_SYMBOL_WARNING " LINK LOST", &lv_font_montserrat_48, lv_color_white()),
                 LV_ALIGN_TOP_LEFT, 16, 40);
    lv_obj_t *msg = label(ui_banner,
                          "The belt may still be running.\n"
                          "Use the treadmill's power switch.\n\n"
                          "Reconnecting to send STOP...",
                          &lv_font_montserrat_32, lv_color_white());
    lv_obj_align(msg, LV_ALIGN_TOP_LEFT, 16, 140);
    lv_obj_set_hidden(ui_banner, true);

    measure_ui_built();
}

static char prev[6][32];

static void set_text(int i, lv_obj_t *o, const char *txt)
{
    if (strcmp(prev[i], txt) != 0) {
        strlcpy(prev[i], txt, sizeof prev[i]);
        lv_label_set_text(o, txt);
    }
}

static const char *op_name(int op)
{
    return op == 0x07 ? "START" : op == 0x02 ? "SPEED" : op == 0x08 ? "STOP" : "cmd";
}

void ui_update(const remote_t *r, uint32_t now_ms)
{
    static uint32_t last = 0;
    if (now_ms - last < 150) {
        return;
    }
    last = now_ms;
    char b[32];
    const bool conn = r->connected, run = r->running, lost = r->lost_while_running && !conn;

    /* No screen if the display never came up; the remote still works over serial. */
    if (ui_status == NULL || !display_lock(-1)) {
        return;
    }
    const bool refused = conn && r->refused_op >= 0 && now_ms - r->refused_at < 6000;
    if (!conn) {
        set_text(0, ui_status, lost ? "LINK LOST" : "Searching for L400...");
    } else if (refused) {
        snprintf(b, sizeof b, "Treadmill refused %s (0x%02X)", op_name(r->refused_op), r->refused_code);
        set_text(0, ui_status, b);
    } else {
        set_text(0, ui_status, run ? "Connected  -  running" : "Connected");
    }
    lv_obj_set_style_text_color(ui_status, !conn ? (lost ? C_STOP : C_WARN) : refused ? C_WARN : C_OK, 0);

    if (conn) {
        remote_fmt_speed(b, sizeof b, r->speed_raw);
    } else {
        strlcpy(b, "--", sizeof b);
    }
    set_text(1, ui_speed, b);
    set_text(5, ui_speed_cap, r->unit_kmh ? "SPEED  km/h" : "SPEED  mph");
    remote_fmt_speed(b, sizeof b, r->target_raw);
    set_text(2, ui_target, b);
    const uint16_t el = r->elapsed_s;
    snprintf(b, sizeof b, "%d:%02d", el / 60, el % 60);
    set_text(3, ui_time, b);
    /* Distance in the speed unit: hundredths of a mile or of a km. */
    const uint32_t hm = r->unit_kmh ? r->distance_m / 10UL : r->distance_m * 100UL / 1609UL;
    snprintf(b, sizeof b, "%lu.%02lu %s", (unsigned long)(hm / 100), (unsigned long)(hm % 100),
             r->unit_kmh ? "km" : "mi");
    set_text(4, ui_dist, b);

    if (conn && !run) {
        lv_obj_remove_state(ui_start, LV_STATE_DISABLED);
    } else {
        lv_obj_add_state(ui_start, LV_STATE_DISABLED);
    }
    lv_label_set_text(ui_start_lbl, run ? "RUNNING" : "START");
    lv_obj_set_hidden(ui_banner, !lost);
    lv_obj_set_hidden(ui_range_warn, !(conn && r->range_unusual));
    display_unlock();
}
