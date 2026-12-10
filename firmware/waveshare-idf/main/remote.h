/* The remote's FTMS logic: the belt state, the target speed and the commands to the Control Point.
 *
 * A port of firmware/waveshare-remote/src/main.cpp, which is the spec: same names (in snake case), same rules, same
 * log lines. It is plain C with no ESP-IDF calls, so test/test_remote.c runs it on the build machine. One task owns a
 * remote_t: main.c's loop feeds it the BLE events, the touch and serial input and the time, and it writes to the
 * Control Point through the function it was given.
 *
 *   START = 07, STOP = 08 01, SET SPEED = 02 <u16 LE>, raw speed in 0.01 mph on the L400 (0.01 km/h per the spec)
 *   Request Control (00) is sent by the connect sequence, before `connected` is set. The L400 answers "failed"
 *   (80 00 04) but then obeys START; without it START is ignored.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Fallback speed range: what the L400 reports (60-380 step 10 = 0.6-3.8 mph). */
#define REMOTE_RAW_MIN 60
#define REMOTE_RAW_MAX 380
#define REMOTE_RAW_STEP 10

/* Writes one Control Point command with response. True when the treadmill acknowledged the write. */
typedef bool (*remote_cp_write_fn)(const uint8_t *payload, size_t len);

typedef struct {
    /* Speed range in use (raw units: 0.01 mph or 0.01 km/h), read from 0x2AD4 on every connect. */
    uint16_t range_min, range_max, range_step;
    bool unit_kmh;      /* anything but the L400's 60-380 is taken as km/h (FTMS spec) */
    bool range_unusual; /* ...and flagged so the user checks the treadmill's display */

    /* Link and belt, from the BLE events. */
    bool connected;
    bool running; /* belt started/starting per machine status */
    bool lost_while_running;
    uint16_t speed_raw;
    uint32_t distance_m;
    uint16_t elapsed_s;
    uint16_t dev_target; /* from Machine Status 0x05 */
    bool dev_target_new;
    int refused_op, refused_code; /* last CP command the treadmill refused */
    uint32_t refused_at;

    /* The target the user picked. */
    uint16_t target_raw;
    bool speed_dirty;         /* target changed, needs sending */
    bool apply_target_on_run; /* send preset once the belt is moving */
    uint32_t last_speed_send_ms, last_user_speed_ms;

    remote_cp_write_fn cp_write;
} remote_t;

/* One loop's worth of user input: touch screen and serial together. */
typedef struct {
    bool stop;
    bool start;
    int steps; /* +1 per press of +, -1 per press of - */
} remote_input_t;

void remote_init(remote_t *r, remote_cp_write_fn cp_write);

uint16_t remote_clamp_speed(const remote_t *r, int raw);

/* Notifications and indications, as they arrive. */
void remote_on_cp(remote_t *r, const uint8_t *d, size_t n, uint32_t now_ms);
void remote_on_status(remote_t *r, const uint8_t *d, size_t n);
void remote_on_data(remote_t *r, const uint8_t *d, size_t n);
void remote_on_disconnect(remote_t *r, int reason);

/* The connect sequence's reads. A NULL or short value keeps (or falls back to) the defaults. */
void remote_on_training_status(remote_t *r, const uint8_t *d, size_t n);
void remote_apply_speed_range(remote_t *r, const uint8_t *d, size_t n);

/* Commands. */
void remote_cmd_stop(remote_t *r);
void remote_cmd_start(remote_t *r);
void remote_adjust_speed(remote_t *r, int dir, uint32_t now_ms);

/* The loop while disconnected: STOP and START have nothing to talk to, but +/- still set a preset. */
void remote_step_offline(remote_t *r, const remote_input_t *in, uint32_t now_ms);

/* Right after a reconnect: a belt that was running when the link dropped gets STOP. */
void remote_on_reconnected(remote_t *r);

/* The loop while connected: STOP first, then START, then +/-; adopts the treadmill's own target; sends a preset
 * once the belt moves; coalesces speed writes to one every 250 ms. */
void remote_step(remote_t *r, const remote_input_t *in, uint32_t now_ms);

/* "3.8": raw 0.01 units to one decimal. */
void remote_fmt_speed(char *buf, size_t len, uint16_t raw);

#ifdef __cplusplus
}
#endif
