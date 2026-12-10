/* Host tests for main/serial_link.c: the one-letter commands, "id", and OpenTouchDeck's hello probe.
 * Built and run by test/run.sh (CI: the waveshare-idf job). */
#include <stdint.h>
#include "check.h"
#include "serial_link.h"

static int identities;
static uint8_t sent[512];
static size_t sent_len;
static int sends;

static void fake_identity(void *ctx)
{
    (void)ctx;
    identities++;
}

static void fake_send(void *ctx, const uint8_t *data, size_t len)
{
    (void)ctx;
    sends++;
    sent_len = len < sizeof sent ? len : sizeof sent;
    memcpy(sent, data, sent_len);
}

static const serial_link_env_t env = {
    .version = "0.2.0",
    .board = "waveshare-5b",
    .elf_sha256 = "c0dbc0db",
    .running_partition = "factory",
    .print_identity = fake_identity,
    .send = fake_send,
};

static serial_link_t link_state;

static void reset(void)
{
    serial_link_init(&link_state);
    identities = 0;
    sends = 0;
    sent_len = 0;
}

static serial_cmds_t feed_str(const char *s, uint32_t now)
{
    serial_cmds_t cmds = { 0 };
    serial_link_feed(&link_state, &env, (const uint8_t *)s, strlen(s), now, &cmds);
    return cmds;
}

/* Frames `body` the way OpenTouchDeck's link-v1 does: 0xC0, escaped body, 0xC0. */
static size_t frame(const uint8_t *body, size_t n, uint8_t *out)
{
    size_t w = 0;
    out[w++] = 0xC0;
    for (size_t i = 0; i < n; i++) {
        if (body[i] == 0xC0 || body[i] == 0xDB) {
            out[w++] = 0xDB;
            out[w++] = body[i] == 0xC0 ? 0xDC : 0xDD;
        } else {
            out[w++] = body[i];
        }
    }
    out[w++] = 0xC0;
    return w;
}

/* A hello request with sequence `seq` and payload `json`, CRC optionally spoiled. */
static size_t hello_request(uint8_t seq, const char *json, bool bad_crc, uint8_t *out)
{
    uint8_t body[128];
    const size_t n = strlen(json);
    body[0] = 1;
    body[1] = 1;
    body[2] = seq;
    body[3] = 0;
    body[4] = (uint8_t)n;
    body[5] = (uint8_t)(n >> 8);
    memcpy(body + 6, json, n);
    uint16_t crc = serial_link_crc16(body, 6 + n);
    if (bad_crc) {
        crc ^= 1;
    }
    body[6 + n] = (uint8_t)crc;
    body[7 + n] = (uint8_t)(crc >> 8);
    return frame(body, 8 + n, out);
}

/* Undoes the framing of what the remote sent. Returns the body length, or 0 for a broken frame. */
static size_t unframe(const uint8_t *in, size_t n, uint8_t *body)
{
    if (n < 2 || in[0] != 0xC0 || in[n - 1] != 0xC0) {
        return 0;
    }
    size_t w = 0;
    for (size_t i = 1; i + 1 < n; i++) {
        if (in[i] == 0xC0) {
            return 0;
        }
        if (in[i] == 0xDB) {
            i++;
            body[w++] = in[i] == 0xDC ? 0xC0 : 0xDB;
        } else {
            body[w++] = in[i];
        }
    }
    return w;
}

static void test_crc16_check_value(void)
{
    CHECK_EQ(serial_link_crc16((const uint8_t *)"123456789", 9), 0x29B1); /* CRC-16/CCITT-FALSE */
}

static void test_one_letter_commands(void)
{
    reset();
    serial_cmds_t c = feed_str("g", 0);
    CHECK(c.start && !c.stop && c.steps == 0);
    c = feed_str("s", 1);
    CHECK(c.stop && !c.start);
    c = feed_str("+++-", 2);
    CHECK_EQ(c.steps, 2);
}

static void test_id_line(void)
{
    reset();
    feed_str("id\n", 0);
    CHECK_EQ(identities, 1);
    feed_str("id\r\n", 1);
    CHECK_EQ(identities, 2);
    feed_str("idx\n", 2);
    feed_str("xid\n", 3);
    feed_str("identity-of-something-long\n", 4); /* cut short, so it can't match */
    CHECK_EQ(identities, 2);
}

static void test_hello_probe_gets_a_reply(void)
{
    reset();
    uint8_t req[256];
    const size_t n = hello_request(42, "{\"m\":\"hello\",\"proto\":1}", false, req);
    serial_cmds_t cmds = { 0 };
    serial_link_feed(&link_state, &env, req, n, 0, &cmds);
    CHECK_EQ(sends, 1);
    CHECK(!cmds.start && !cmds.stop && cmds.steps == 0);

    uint8_t body[512];
    const size_t len = unframe(sent, sent_len, body);
    CHECK(len > 8);
    CHECK_EQ(body[0], 1);  /* ver */
    CHECK_EQ(body[1], 1);  /* message */
    CHECK_EQ(body[2], 42); /* the request's seq */
    CHECK_EQ(body[3], 1);  /* response */
    const size_t json_len = (size_t)(body[4] | (body[5] << 8));
    CHECK_EQ(len, json_len + 8);
    CHECK_EQ(serial_link_crc16(body, 6 + json_len), body[6 + json_len] | (body[7 + json_len] << 8));
    char json[400] = { 0 };
    memcpy(json, body + 6, json_len < sizeof json - 1 ? json_len : sizeof json - 1);
    CHECK(strstr(json, "\"m\":\"hello\"") != NULL);
    CHECK(strstr(json, "\"product\":\"l400-remote\"") != NULL);
    CHECK(strstr(json, "\"version\":\"0.2.0\"") != NULL);
    CHECK(strstr(json, "\"board\":\"waveshare-5b\"") != NULL);
    CHECK(strstr(json, "\"elf_sha256\":\"c0dbc0db\"") != NULL);
    CHECK(strstr(json, "\"running\":\"factory\"") != NULL);
}

static void test_hello_with_spaces_around_the_colon(void)
{
    reset();
    uint8_t req[256];
    const size_t n = hello_request(1, "{\"m\" :  \"hello\"}", false, req);
    serial_cmds_t cmds = { 0 };
    serial_link_feed(&link_state, &env, req, n, 0, &cmds);
    CHECK_EQ(sends, 1);
}

static void test_bad_frames_get_no_reply(void)
{
    reset();
    uint8_t req[256];
    serial_cmds_t cmds = { 0 };
    size_t n = hello_request(1, "{\"m\":\"hello\"}", true, req);
    serial_link_feed(&link_state, &env, req, n, 0, &cmds);
    CHECK_EQ(sends, 0); /* bad CRC */
    n = hello_request(1, "{\"m\":\"other\"}", false, req);
    serial_link_feed(&link_state, &env, req, n, 1, &cmds);
    CHECK_EQ(sends, 0); /* another message */
    n = hello_request(1, "{\"m\":\"hello\"}", false, req);
    req[2] ^= 0x01; /* type 0: not a message */
    serial_link_feed(&link_state, &env, req, n, 2, &cmds);
    CHECK_EQ(sends, 0);
    static const uint8_t bad_escape[] = { 0xC0, 0x01, 0xDB, 0x41, 0xC0 };
    serial_link_feed(&link_state, &env, bad_escape, sizeof bad_escape, 3, &cmds);
    CHECK_EQ(sends, 0);
}

static void test_binary_never_starts_or_stops_the_belt(void)
{
    reset();
    /* a frame start, then text that would be commands */
    static const uint8_t junk[] = { 0xC0, 'g', 's', '+', '-', '\n', 'i', 'd', '\n' };
    serial_cmds_t cmds = { 0 };
    serial_link_feed(&link_state, &env, junk, sizeof junk, 100, &cmds);
    CHECK(!cmds.start && !cmds.stop && cmds.steps == 0);
    CHECK_EQ(identities, 0);
    /* still frame data before the line has been quiet for 500 ms */
    serial_link_feed(&link_state, &env, NULL, 0, 600, &cmds);
    cmds = feed_str("g", 600);
    CHECK(!cmds.start);
    /* quiet for more than 500 ms: back to text */
    serial_link_feed(&link_state, &env, NULL, 0, 1101, &cmds);
    cmds = feed_str("g", 1101);
    CHECK(cmds.start);
}

static void test_oversized_frame_is_dropped(void)
{
    reset();
    uint8_t big[200];
    big[0] = 0xC0;
    memset(big + 1, 'x', sizeof big - 2);
    big[sizeof big - 1] = 0xC0;
    serial_cmds_t cmds = { 0 };
    serial_link_feed(&link_state, &env, big, sizeof big, 0, &cmds);
    CHECK_EQ(sends, 0);
}

static void test_reply_escapes_framing_bytes(void)
{
    /* Find a seq whose reply has a 0xC0 or 0xDB in its header or CRC, and check it is escaped. */
    int escaped = 0;
    for (int seq = 0; seq < 256; seq++) {
        uint8_t out[512];
        const size_t n = serial_link_hello((uint8_t)seq, &env, out, sizeof out);
        CHECK(n > 0);
        for (size_t i = 1; i + 1 < n; i++) {
            CHECK(out[i] != 0xC0);
            escaped += out[i] == 0xDB;
        }
        uint8_t body[512];
        CHECK(unframe(out, n, body) > 8);
        CHECK_EQ(body[2], seq);
    }
    CHECK(escaped > 0);
    uint8_t tiny[16];
    CHECK_EQ(serial_link_hello(1, &env, tiny, sizeof tiny), 0); /* doesn't fit: nothing, not half a frame */
}

int main(void)
{
    RUN(test_crc16_check_value);
    RUN(test_one_letter_commands);
    RUN(test_id_line);
    RUN(test_hello_probe_gets_a_reply);
    RUN(test_hello_with_spaces_around_the_colon);
    RUN(test_bad_frames_get_no_reply);
    RUN(test_binary_never_starts_or_stops_the_belt);
    RUN(test_oversized_frame_is_dropped);
    RUN(test_reply_escapes_framing_bytes);
    return check_report("test_serial_link");
}
