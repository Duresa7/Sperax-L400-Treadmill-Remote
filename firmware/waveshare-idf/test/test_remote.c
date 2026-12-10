/* Host tests for main/remote.c: the FTMS logic and the safety rules it ports from the Arduino build.
 * Built and run by test/run.sh (CI: the waveshare-idf job). */
#include <stdint.h>
#include "check.h"
#include "remote.h"

/* ---------------- A fake Control Point ---------------- */

#define MAX_WRITES 16
static uint8_t writes[MAX_WRITES][4];
static size_t write_len[MAX_WRITES];
static int n_writes;
static bool write_ok = true;

static bool fake_cp_write(const uint8_t *p, size_t n)
{
    if (n_writes < MAX_WRITES && n <= sizeof writes[0]) {
        memcpy(writes[n_writes], p, n);
        write_len[n_writes] = n;
    }
    n_writes++;
    return write_ok;
}

static bool wrote(int i, const uint8_t *p, size_t n)
{
    return i < n_writes && write_len[i] == n && memcmp(writes[i], p, n) == 0;
}

static const uint8_t STOP[] = { 0x08, 0x01 };
static const uint8_t START[] = { 0x07 };

static remote_t r;
static const remote_input_t NONE = { 0 };

/* A remote connected to an idle L400 (the connect sequence's reads included). */
static void connected_l400(void)
{
    remote_init(&r, fake_cp_write);
    n_writes = 0;
    write_ok = true;
    static const uint8_t idle[] = { 0x00, 0x01 };
    static const uint8_t l400_range[] = { 0x3c, 0x00, 0x7c, 0x01, 0x0a, 0x00 };
    remote_on_training_status(&r, idle, sizeof idle);
    remote_apply_speed_range(&r, l400_range, sizeof l400_range);
    r.connected = true;
}

static void cp_reply(uint8_t op, uint8_t result, uint32_t now)
{
    const uint8_t d[] = { 0x80, op, result };
    remote_on_cp(&r, d, sizeof d, now);
}

/* The belt confirmed START and the countdown is over: it moves at the minimum. */
static void belt_moving_at(uint16_t raw)
{
    const uint8_t d[] = { 0x86, 0x04, (uint8_t)raw, (uint8_t)(raw >> 8), 0x3c, 0x00, 0x00, 0x00, 0x00,
                          0x00, 0x00, 0xff, 0xff, 0xff, 0x04, 0x00 };
    remote_on_data(&r, d, sizeof d);
}

/* ---------------- Tests ---------------- */

static void test_defaults_are_the_l400_range(void)
{
    remote_init(&r, fake_cp_write);
    CHECK_EQ(r.range_min, 60);
    CHECK_EQ(r.range_max, 380);
    CHECK_EQ(r.range_step, 10);
    CHECK_EQ(r.target_raw, 60);
    CHECK_EQ(r.refused_op, -1);
    CHECK(!r.connected && !r.running && !r.unit_kmh && !r.range_unusual);
}

static void test_speed_range_l400_is_mph(void)
{
    connected_l400();
    CHECK_EQ(r.range_min, 60);
    CHECK_EQ(r.range_max, 380);
    CHECK(!r.unit_kmh && !r.range_unusual);
}

static void test_speed_range_other_is_kmh_and_flagged(void)
{
    remote_init(&r, fake_cp_write);
    static const uint8_t kmh[] = { 0x64, 0x00, 0x58, 0x02, 0x0a, 0x00 }; /* 100-600 step 10 */
    remote_apply_speed_range(&r, kmh, sizeof kmh);
    CHECK_EQ(r.range_min, 100);
    CHECK_EQ(r.range_max, 600);
    CHECK(r.unit_kmh && r.range_unusual);
    CHECK_EQ(r.target_raw, 100); /* an untouched target follows the new minimum */
}

static void test_speed_range_bad_reads_fall_back(void)
{
    static const uint8_t zero_min[] = { 0x00, 0x00, 0x7c, 0x01, 0x0a, 0x00 };
    static const uint8_t max_below_min[] = { 0x7c, 0x01, 0x3c, 0x00, 0x0a, 0x00 };
    static const uint8_t zero_step[] = { 0x3c, 0x00, 0x7c, 0x01, 0x00, 0x00 };
    static const uint8_t kmh[] = { 0x64, 0x00, 0x58, 0x02, 0x0a, 0x00 };
    const uint8_t *bad[] = { zero_min, max_below_min, zero_step };
    for (int i = 0; i < 3; i++) {
        remote_init(&r, fake_cp_write);
        remote_apply_speed_range(&r, kmh, sizeof kmh);
        remote_apply_speed_range(&r, bad[i], 6);
        CHECK_EQ(r.range_min, 60);
        CHECK_EQ(r.range_max, 380);
        CHECK_EQ(r.range_step, 10);
        CHECK(!r.unit_kmh && !r.range_unusual);
    }
    remote_init(&r, fake_cp_write);
    remote_apply_speed_range(&r, kmh, 5); /* too short */
    CHECK_EQ(r.range_min, 60);
    remote_apply_speed_range(&r, NULL, 0); /* the read failed */
    CHECK_EQ(r.range_max, 380);
}

static void test_speed_range_small_step_and_clamp(void)
{
    remote_init(&r, fake_cp_write);
    r.target_raw = 380; /* picked offline */
    static const uint8_t narrow[] = { 0x3c, 0x00, 0x2c, 0x01, 0x01, 0x00 }; /* 60-300 step 1 */
    remote_apply_speed_range(&r, narrow, sizeof narrow);
    CHECK_EQ(r.range_step, 10); /* 0.1 is the smallest step shown */
    CHECK_EQ(r.target_raw, 300); /* clamped into the range */
}

static void test_training_status(void)
{
    remote_init(&r, fake_cp_write);
    static const uint8_t active[] = { 0x00, 0x0d };
    remote_on_training_status(&r, active, sizeof active);
    CHECK(r.running);
    static const uint8_t idle[] = { 0x00, 0x01 };
    remote_on_training_status(&r, idle, sizeof idle);
    CHECK(!r.running);
    remote_on_training_status(&r, active, 1); /* too short: unchanged */
    CHECK(!r.running);
}

static void test_running_only_after_start_is_confirmed(void)
{
    connected_l400();
    const remote_input_t start = { .start = true };
    remote_step(&r, &start, 1000);
    CHECK(wrote(0, START, sizeof START));
    CHECK(!r.running); /* not before the treadmill says so */
    cp_reply(0x07, 0x01, 1100);
    CHECK(r.running);
}

static void test_start_refused(void)
{
    connected_l400();
    cp_reply(0x07, 0x04, 500);
    CHECK(!r.running);
    CHECK_EQ(r.refused_op, 0x07);
    CHECK_EQ(r.refused_code, 0x04);
    CHECK_EQ(r.refused_at, 500);
}

static void test_request_control_failure_is_not_a_refusal(void)
{
    connected_l400();
    cp_reply(0x00, 0x04, 10); /* the L400 always answers 80 00 04 */
    CHECK_EQ(r.refused_op, -1);
}

static void test_stop_when_already_stopped(void)
{
    connected_l400();
    r.running = true;
    cp_reply(0x08, 0x04, 10);
    CHECK(!r.running);
    CHECK_EQ(r.refused_op, -1); /* not shown as a refusal */
}

static void test_machine_status(void)
{
    connected_l400();
    static const uint8_t started[] = { 0x04 };
    remote_on_status(&r, started, 1);
    CHECK(r.running);
    static const uint8_t stopped[] = { 0x02, 0x01 };
    remote_on_status(&r, stopped, sizeof stopped);
    CHECK(!r.running);
    r.running = true;
    static const uint8_t safety_key[] = { 0x03 };
    remote_on_status(&r, safety_key, 1);
    CHECK(!r.running);
    static const uint8_t target[] = { 0x05, 0xbe, 0x00 };
    remote_on_status(&r, target, sizeof target);
    CHECK(r.dev_target_new);
    CHECK_EQ(r.dev_target, 190);
}

static void test_treadmill_data_real_packets(void)
{
    connected_l400();
    /* recon/test_start_stop_20261207.log, 4 s into a run at 0.6 mph */
    static const uint8_t running[] = { 0x86, 0x04, 0x3c, 0x00, 0x3c, 0x00, 0x00, 0x00,
                                       0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x04, 0x00 };
    remote_on_data(&r, running, sizeof running);
    CHECK_EQ(r.speed_raw, 60);
    CHECK_EQ(r.distance_m, 0);
    CHECK_EQ(r.elapsed_s, 4);
    static const uint8_t stopping[] = { 0x86, 0x04, 0x1e, 0x00, 0x3c, 0x00, 0x00, 0x00,
                                        0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x05, 0x00 };
    remote_on_data(&r, stopping, sizeof stopping);
    CHECK_EQ(r.speed_raw, 30);
    CHECK_EQ(r.elapsed_s, 5);
    static const uint8_t distance[] = { 0x04, 0x00, 0x64, 0x00, 0x01, 0x02, 0x03 };
    remote_on_data(&r, distance, sizeof distance);
    CHECK_EQ(r.distance_m, 0x030201);
    static const uint8_t truncated[] = { 0x86, 0x04, 0x46, 0x00 };
    remote_on_data(&r, truncated, sizeof truncated);
    CHECK_EQ(r.speed_raw, 70);   /* what fits is read */
    CHECK_EQ(r.elapsed_s, 5);    /* the rest is left alone */
    remote_on_data(&r, truncated, 1);
    CHECK_EQ(r.speed_raw, 70);
}

static void test_preset_is_sent_once_the_belt_moves(void)
{
    connected_l400();
    const remote_input_t plus3 = { .steps = 3 };
    remote_step(&r, &plus3, 100); /* stopped: a preset */
    CHECK_EQ(r.target_raw, 90);
    CHECK_EQ(n_writes, 0);
    const remote_input_t start = { .start = true };
    remote_step(&r, &start, 200);
    CHECK(wrote(0, START, sizeof START));
    CHECK(r.apply_target_on_run);
    cp_reply(0x07, 0x01, 300);
    remote_step(&r, &NONE, 400); /* countdown: speed still 0 */
    CHECK_EQ(n_writes, 1);
    belt_moving_at(60);
    remote_step(&r, &NONE, 4000);
    const uint8_t speed90[] = { 0x02, 90, 0x00 };
    CHECK(wrote(1, speed90, sizeof speed90));
    CHECK(!r.apply_target_on_run);
}

static void test_presses_during_countdown_become_the_preset(void)
{
    connected_l400();
    r.running = true; /* confirmed, belt not moving yet */
    const remote_input_t plus = { .steps = 1 };
    remote_step(&r, &plus, 100);
    CHECK(r.apply_target_on_run);
    CHECK_EQ(n_writes, 0);
}

static void test_speed_writes_are_coalesced(void)
{
    connected_l400();
    r.running = true;
    belt_moving_at(60);
    const remote_input_t plus = { .steps = 1 };
    remote_step(&r, &plus, 1000);
    CHECK_EQ(n_writes, 1); /* 0.7 */
    remote_step(&r, &plus, 1100);
    remote_step(&r, &plus, 1200);
    CHECK_EQ(n_writes, 1); /* within 250 ms: held back */
    remote_step(&r, &NONE, 1251);
    CHECK_EQ(n_writes, 2);
    const uint8_t speed90[] = { 0x02, 90, 0x00 };
    CHECK(wrote(1, speed90, sizeof speed90)); /* one write with the latest target */
}

static void test_limits_send_nothing(void)
{
    connected_l400();
    r.running = true;
    belt_moving_at(60);
    const remote_input_t minus = { .steps = -1 };
    remote_step(&r, &minus, 1000);
    CHECK_EQ(n_writes, 0);
    CHECK_EQ(r.target_raw, 60);
    const remote_input_t lots = { .steps = 100 };
    remote_step(&r, &lots, 2000);
    CHECK_EQ(r.target_raw, 380); /* clamped to the reported max */
    const uint8_t speed380[] = { 0x02, 0x7c, 0x01 };
    CHECK(wrote(0, speed380, sizeof speed380));
}

static void test_stop_wins_and_cancels_pending_speed(void)
{
    connected_l400();
    r.running = true;
    r.speed_dirty = true;
    r.apply_target_on_run = true;
    const remote_input_t all = { .stop = true, .start = true, .steps = 5 };
    remote_step(&r, &all, 1000);
    CHECK_EQ(n_writes, 1);
    CHECK(wrote(0, STOP, sizeof STOP));
    CHECK(!r.speed_dirty && !r.apply_target_on_run);
    CHECK_EQ(r.target_raw, 60); /* the steps that came with STOP are dropped */
}

static void test_start_while_running_sends_nothing(void)
{
    connected_l400();
    r.running = true;
    const remote_input_t start = { .start = true };
    remote_step(&r, &start, 1000);
    CHECK_EQ(n_writes, 0);
}

static void test_commands_need_a_link(void)
{
    remote_init(&r, fake_cp_write);
    n_writes = 0;
    remote_cmd_stop(&r);
    remote_cmd_start(&r);
    CHECK_EQ(n_writes, 0);
}

static void test_offline_presets(void)
{
    remote_init(&r, fake_cp_write);
    n_writes = 0;
    const remote_input_t in = { .stop = true, .start = true, .steps = 2 };
    remote_step_offline(&r, &in, 100);
    CHECK_EQ(r.target_raw, 80);
    CHECK_EQ(n_writes, 0); /* STOP and START have nothing to talk to */
}

static void test_link_lost_while_running_stops_on_reconnect(void)
{
    connected_l400();
    r.running = true;
    remote_on_disconnect(&r, 520);
    CHECK(!r.connected);
    CHECK(r.lost_while_running);
    /* the connect sequence runs again; the belt still reads as active */
    static const uint8_t active[] = { 0x00, 0x0d };
    remote_on_training_status(&r, active, sizeof active);
    r.connected = true;
    n_writes = 0;
    remote_on_reconnected(&r);
    CHECK_EQ(n_writes, 1);
    CHECK(wrote(0, STOP, sizeof STOP));
    CHECK(!r.lost_while_running);
}

static void test_link_lost_while_stopped_sends_nothing_on_reconnect(void)
{
    connected_l400();
    remote_on_disconnect(&r, 520);
    CHECK(!r.lost_while_running);
    r.connected = true;
    remote_on_reconnected(&r);
    CHECK_EQ(n_writes, 0);
}

static void test_stop_sent_on_reconnect_even_if_belt_reads_idle(void)
{
    connected_l400();
    r.running = true;
    remote_on_disconnect(&r, 520);
    static const uint8_t idle[] = { 0x00, 0x01 };
    remote_on_training_status(&r, idle, sizeof idle);
    r.connected = true;
    remote_on_reconnected(&r);
    CHECK(wrote(0, STOP, sizeof STOP));
}

static void test_device_target_adoption(void)
{
    connected_l400();
    r.running = true;
    belt_moving_at(60);
    static const uint8_t target150[] = { 0x05, 0x96, 0x00 };
    remote_on_status(&r, target150, sizeof target150);
    remote_step(&r, &NONE, 10000); /* nothing of ours in flight */
    CHECK_EQ(r.target_raw, 150);

    const remote_input_t plus = { .steps = 1 };
    remote_step(&r, &plus, 20000); /* our press: 1.6 sent */
    remote_on_status(&r, target150, sizeof target150); /* a stale 0x05 */
    remote_step(&r, &NONE, 20500);
    CHECK_EQ(r.target_raw, 160);

    static const uint8_t target999[] = { 0x05, 0xe7, 0x03 };
    remote_on_status(&r, target999, sizeof target999); /* out of range */
    remote_step(&r, &NONE, 40000);
    CHECK_EQ(r.target_raw, 160);
}

static void test_write_failure_keeps_start_unconfirmed(void)
{
    connected_l400();
    r.speed_raw = 99;
    write_ok = false;
    remote_cmd_start(&r);
    CHECK_EQ(r.speed_raw, 99); /* telemetry is reset only when START went out */
    write_ok = true;
}

static void test_fmt_speed(void)
{
    char b[8];
    remote_fmt_speed(b, sizeof b, 380);
    CHECK(strcmp(b, "3.8") == 0);
    remote_fmt_speed(b, sizeof b, 65);
    CHECK(strcmp(b, "0.6") == 0);
    remote_fmt_speed(b, sizeof b, 0);
    CHECK(strcmp(b, "0.0") == 0);
}

int main(void)
{
    RUN(test_defaults_are_the_l400_range);
    RUN(test_speed_range_l400_is_mph);
    RUN(test_speed_range_other_is_kmh_and_flagged);
    RUN(test_speed_range_bad_reads_fall_back);
    RUN(test_speed_range_small_step_and_clamp);
    RUN(test_training_status);
    RUN(test_running_only_after_start_is_confirmed);
    RUN(test_start_refused);
    RUN(test_request_control_failure_is_not_a_refusal);
    RUN(test_stop_when_already_stopped);
    RUN(test_machine_status);
    RUN(test_treadmill_data_real_packets);
    RUN(test_preset_is_sent_once_the_belt_moves);
    RUN(test_presses_during_countdown_become_the_preset);
    RUN(test_speed_writes_are_coalesced);
    RUN(test_limits_send_nothing);
    RUN(test_stop_wins_and_cancels_pending_speed);
    RUN(test_start_while_running_sends_nothing);
    RUN(test_commands_need_a_link);
    RUN(test_offline_presets);
    RUN(test_link_lost_while_running_stops_on_reconnect);
    RUN(test_link_lost_while_stopped_sends_nothing_on_reconnect);
    RUN(test_stop_sent_on_reconnect_even_if_belt_reads_idle);
    RUN(test_device_target_adoption);
    RUN(test_write_failure_keeps_start_unconfirmed);
    RUN(test_fmt_speed);
    return check_report("test_remote");
}
