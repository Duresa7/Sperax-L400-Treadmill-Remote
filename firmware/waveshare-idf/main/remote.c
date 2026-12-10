/* See remote.h. Each function names the Arduino code it ports (firmware/waveshare-remote/src/main.cpp). */
#include "remote.h"
#include <stdio.h>
#include <string.h>

void remote_init(remote_t *r, remote_cp_write_fn cp_write)
{
    memset(r, 0, sizeof *r);
    r->range_min = REMOTE_RAW_MIN;
    r->range_max = REMOTE_RAW_MAX;
    r->range_step = REMOTE_RAW_STEP;
    r->refused_op = -1;
    r->target_raw = REMOTE_RAW_MIN;
    r->cp_write = cp_write;
}

/* clampSpeed */
uint16_t remote_clamp_speed(const remote_t *r, int raw)
{
    if (raw < r->range_min) {
        return r->range_min;
    }
    if (raw > r->range_max) {
        return r->range_max;
    }
    return (uint16_t)raw;
}

/* ---------------- BLE callbacks ---------------- */

/* ClientCB::onDisconnect */
void remote_on_disconnect(remote_t *r, int reason)
{
    r->connected = false;
    if (r->running) {
        r->lost_while_running = true;
    }
    printf("!! BLE disconnected (reason %d)%s\n", reason,
           r->running ? " WHILE RUNNING - will reconnect and STOP" : "");
}

/* onCP */
void remote_on_cp(remote_t *r, const uint8_t *d, size_t n, uint32_t now_ms)
{
    if (n >= 3 && d[0] == 0x80) {
        if (d[1] == 0x08 && d[2] == 0x04) {
            r->running = false; /* STOP rejected = already stopped */
        }
        if (d[1] == 0x07) {
            r->running = d[2] == 0x01; /* START confirmed (or refused) */
        }
        if (d[2] != 0x01 && d[1] != 0x00 && !(d[1] == 0x08 && d[2] == 0x04)) {
            r->refused_op = d[1];
            r->refused_code = d[2];
            r->refused_at = now_ms;
        }
        printf("   CP reply op=0x%02X result=0x%02X%s\n", d[1], d[2], d[2] == 1 ? " ok" : "");
    }
}

/* onStatus */
void remote_on_status(remote_t *r, const uint8_t *d, size_t n)
{
    if (n == 0) {
        return;
    }
    switch (d[0]) {
    case 0x04: /* started by user */
        r->running = true;
        break;
    case 0x01: /* reset */
    case 0x02: /* stopped */
    case 0x03: /* safety key */
        r->running = false;
        break;
    case 0x05: /* target speed changed (u16) */
        if (n >= 3) {
            r->dev_target = (uint16_t)(d[1] | (d[2] << 8));
            r->dev_target_new = true;
        }
        break;
    default:
        break;
    }
    printf("   status 0x%02X -> %s\n", d[0], r->running ? "RUNNING" : "STOPPED");
}

/* onData: Treadmill Data (0x2ACD). Fields are present per the flags, in this order. */
void remote_on_data(remote_t *r, const uint8_t *d, size_t n)
{
    if (n < 2) {
        return;
    }
    const uint16_t flags = (uint16_t)(d[0] | (d[1] << 8));
    size_t i = 2;
#define HAS(k) (i + (k) <= n)
    if (!(flags & 0x0001)) {
        if (!HAS(2)) {
            return;
        }
        r->speed_raw = (uint16_t)(d[i] | (d[i + 1] << 8));
        i += 2;
    }
    if (flags & 0x0002) {
        i += 2; /* average speed */
    }
    if (flags & 0x0004) {
        if (!HAS(3)) {
            return;
        }
        r->distance_m = (uint32_t)d[i] | ((uint32_t)d[i + 1] << 8) | ((uint32_t)d[i + 2] << 16);
        i += 3;
    }
    if (flags & 0x0008) {
        i += 4; /* incline + ramp */
    }
    if (flags & 0x0010) {
        i += 4; /* elevation gain */
    }
    if (flags & 0x0020) {
        i += 1; /* inst pace */
    }
    if (flags & 0x0040) {
        i += 1; /* avg pace */
    }
    if (flags & 0x0080) {
        i += 5; /* energy */
    }
    if (flags & 0x0100) {
        i += 1; /* heart rate */
    }
    if (flags & 0x0200) {
        i += 1; /* METs */
    }
    if (flags & 0x0400) {
        if (!HAS(2)) {
            return;
        }
        r->elapsed_s = (uint16_t)(d[i] | (d[i + 1] << 8));
    }
#undef HAS
}

/* ---------------- Connect sequence ---------------- */

/* connectTreadmill: learn whether the belt is already active (Training Status 0x01 = Idle). */
void remote_on_training_status(remote_t *r, const uint8_t *d, size_t n)
{
    if (d != NULL && n >= 2) {
        r->running = d[1] != 0x01;
        printf("Training status 0x%02X -> %s\n", d[1], r->running ? "belt active" : "idle");
    }
}

/* applySpeedRange. Supported Speed Range (0x2AD4): min, max, step as u16 LE. 60-380 is the L400's mph firmware;
 * anything else is taken as km/h per the FTMS spec and flagged. A failed or nonsensical read (too short, zero min,
 * max <= min, zero step) keeps the L400 fallback. */
void remote_apply_speed_range(remote_t *r, const uint8_t *d, size_t n)
{
    const uint16_t old_min = r->range_min;
    uint16_t mn = 0, mx = 0, st = 0;
    if (d != NULL && n >= 6) {
        mn = (uint16_t)(d[0] | (d[1] << 8));
        mx = (uint16_t)(d[2] | (d[3] << 8));
        st = (uint16_t)(d[4] | (d[5] << 8));
    }
    const bool valid = mn > 0 && mx > mn && st > 0;
    if (valid) {
        r->range_min = mn;
        r->range_max = mx;
        r->range_step = st < 10 ? 10 : st; /* 0.1 is the smallest step shown */
        r->unit_kmh = r->range_unusual = !(mn == REMOTE_RAW_MIN && mx == REMOTE_RAW_MAX);
    } else {
        r->range_min = REMOTE_RAW_MIN;
        r->range_max = REMOTE_RAW_MAX;
        r->range_step = REMOTE_RAW_STEP;
        r->unit_kmh = r->range_unusual = false;
    }
    /* An untouched target follows the new minimum; anything else is clamped into the range. */
    r->target_raw = r->target_raw == old_min ? r->range_min : remote_clamp_speed(r, r->target_raw);
    printf("Speed range %u-%u step %u (%s): %s%s\n", r->range_min, r->range_max, r->range_step,
           valid ? "treadmill" : "fallback", r->unit_kmh ? "km/h" : "mph",
           r->range_unusual ? " - looks unusual, check the treadmill's display" : "");
}

/* ---------------- Commands ---------------- */

/* cpWrite */
static bool cp_write(remote_t *r, const uint8_t *p, size_t n, const char *label)
{
    if (!r->connected || r->cp_write == NULL) {
        printf("CP %s: not connected\n", label);
        return false;
    }
    const bool ok = r->cp_write(p, n);
    printf("CP -> %s %s\n", label, ok ? "" : "WRITE FAILED");
    return ok;
}

/* cmdStop */
void remote_cmd_stop(remote_t *r)
{
    static const uint8_t p[] = { 0x08, 0x01 };
    cp_write(r, p, sizeof p, "STOP");
    r->speed_dirty = r->apply_target_on_run = false;
}

/* cmdStart */
void remote_cmd_start(remote_t *r)
{
    static const uint8_t p[] = { 0x07 };
    if (cp_write(r, p, sizeof p, "START")) { /* running is set when the treadmill confirms */
        r->speed_raw = 0;                    /* drop stale telemetry from the previous run */
        r->elapsed_s = 0;
        r->distance_m = 0;
        r->apply_target_on_run = r->target_raw != r->range_min;
    }
}

/* sendSpeed */
static void send_speed(remote_t *r)
{
    const uint16_t v = remote_clamp_speed(r, r->target_raw); /* never send outside the reported range */
    const uint8_t p[] = { 0x02, (uint8_t)(v & 0xFF), (uint8_t)(v >> 8) };
    char label[24];
    snprintf(label, sizeof label, "SPEED %d.%d", v / 100, (v % 100) / 10);
    cp_write(r, p, sizeof p, label);
}

/* adjustSpeed */
void remote_adjust_speed(remote_t *r, int dir, uint32_t now_ms)
{
    const uint16_t nt = remote_clamp_speed(r, (int)r->target_raw + dir * (int)r->range_step);
    if (nt == r->target_raw) {
        return; /* already at the limit: nothing to send */
    }
    r->target_raw = nt;
    r->last_user_speed_ms = now_ms;
    /* Belt moving: send now. Countdown or stopped: keep as a preset, applied once it moves. */
    if (r->running && r->speed_raw >= r->range_min) {
        r->speed_dirty = true;
    } else if (r->running) {
        r->apply_target_on_run = true;
    }
}

static void apply_steps(remote_t *r, int steps, uint32_t now_ms)
{
    for (; steps > 0; steps--) {
        remote_adjust_speed(r, +1, now_ms);
    }
    for (; steps < 0; steps++) {
        remote_adjust_speed(r, -1, now_ms);
    }
}

/* ---------------- loop() ---------------- */

void remote_step_offline(remote_t *r, const remote_input_t *in, uint32_t now_ms)
{
    /* STOP has nothing to talk to yet; a belt lost mid-run is stopped as soon as we reconnect. */
    apply_steps(r, in->steps, now_ms); /* presets still work offline */
}

void remote_on_reconnected(remote_t *r)
{
    if (r->lost_while_running) {
        printf("Reconnected after losing link mid-run -> STOP\n");
        remote_cmd_stop(r);
        r->lost_while_running = false;
    }
}

void remote_step(remote_t *r, const remote_input_t *in, uint32_t now_ms)
{
    /* Inputs: STOP first, always; it also cancels anything queued with it. */
    if (in->stop) {
        remote_cmd_stop(r);
    } else if (in->start) {
        if (!r->running) {
            remote_cmd_start(r);
        }
    } else {
        apply_steps(r, in->steps, now_ms);
    }

    /* Adopt the treadmill's own target (e.g. changed from the app), but never while
     * our own change is in flight - a stale 0x05 must not undo the user's presses. */
    if (r->dev_target_new) {
        r->dev_target_new = false;
        const uint16_t t = r->dev_target;
        if (!r->speed_dirty && !r->apply_target_on_run && now_ms - r->last_user_speed_ms > 1500 &&
            now_ms - r->last_speed_send_ms > 1500 && t >= r->range_min && t <= r->range_max) {
            r->target_raw = t;
        }
    }
    const uint16_t sp = r->speed_raw;
    /* Apply a preset chosen while stopped once the belt is moving after the countdown. */
    if (r->running && r->apply_target_on_run && sp >= r->range_min) {
        r->apply_target_on_run = false;
        r->speed_dirty = r->target_raw != sp;
    }
    /* Coalesce rapid +/- presses into at most one write every 250 ms. */
    if (r->speed_dirty && now_ms - r->last_speed_send_ms > 250) {
        r->speed_dirty = false;
        r->last_speed_send_ms = now_ms;
        send_speed(r);
    }
}

/* fmtMph */
void remote_fmt_speed(char *buf, size_t len, uint16_t raw)
{
    snprintf(buf, len, "%d.%d", raw / 100, (raw % 100) / 10);
}
