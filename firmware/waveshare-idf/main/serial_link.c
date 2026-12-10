/* See serial_link.h. Each function names the Arduino code it ports (firmware/waveshare-remote/src/main.cpp). */
#include "serial_link.h"
#include <stdio.h>
#include <string.h>

enum { RX_TEXT, RX_FRAME, RX_ESCAPE };

#define QUIET_MS 500
#define MAX_JSON 320

void serial_link_init(serial_link_t *link)
{
    memset(link, 0, sizeof *link);
    link->state = RX_TEXT;
}

/* crc16 */
uint16_t serial_link_crc16(const uint8_t *p, size_t n)
{
    uint16_t crc = 0xFFFF;
    while (n--) {
        crc ^= (uint16_t)(*p++ << 8);
        for (int i = 0; i < 8; i++) {
            crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
        }
    }
    return crc;
}

/* messageIs: true when the JSON payload's "m" is `want`. */
static bool message_is(const uint8_t *p, size_t n, const char *want)
{
    const size_t w = strlen(want);
    for (size_t i = 0; i + 3 <= n; i++) {
        if (p[i] != '"' || p[i + 1] != 'm' || p[i + 2] != '"') {
            continue;
        }
        size_t j = i + 3;
        while (j < n && p[j] == ' ') {
            j++;
        }
        if (j >= n || p[j] != ':') {
            continue;
        }
        for (j++; j < n && p[j] == ' '; j++) {
        }
        return j + w + 2 <= n && p[j] == '"' && memcmp(p + j + 1, want, w) == 0 && p[j + 1 + w] == '"';
    }
    return false;
}

/* sendHello. The reply carries every field of OpenTouchDeck's hello, so its parser accepts it unchanged:
 * sinks, recovery and layout are fixed values, elf_sha256 and running describe this build. */
size_t serial_link_hello(uint8_t seq, const serial_link_env_t *env, uint8_t *out, size_t cap)
{
    uint8_t body[6 + MAX_JSON + 2];
    const int n = snprintf((char *)(body + 6), MAX_JSON,
                           "{\"m\":\"hello\",\"ok\":true,\"product\":\"l400-remote\",\"proto\":1,\"version\":\"%s\","
                           "\"board\":\"%s\",\"elf_sha256\":\"%s\",\"running\":\"%s\",\"sinks\":[],\"recovery\":false,"
                           "\"layout\":\"none\"}",
                           env->version, env->board, env->elf_sha256, env->running_partition);
    if (n <= 0 || (size_t)n >= MAX_JSON) {
        return 0;
    }
    body[0] = 1; /* ver */
    body[1] = 1; /* message */
    body[2] = seq;
    body[3] = 1; /* response */
    body[4] = (uint8_t)n;
    body[5] = (uint8_t)(n >> 8);
    const uint16_t crc = serial_link_crc16(body, 6 + (size_t)n);
    body[6 + n] = (uint8_t)crc;
    body[7 + n] = (uint8_t)(crc >> 8);

    size_t w = 0;
    if (cap < 2) {
        return 0;
    }
    out[w++] = 0xC0;
    for (size_t i = 0; i < 8u + (size_t)n; i++) {
        const bool esc = body[i] == 0xC0 || body[i] == 0xDB;
        if (w + (esc ? 2 : 1) + 1 > cap) {
            return 0; /* no room for this byte and the closing 0xC0 */
        }
        if (esc) {
            out[w++] = 0xDB;
            out[w++] = body[i] == 0xC0 ? 0xDC : 0xDD;
        } else {
            out[w++] = body[i];
        }
    }
    out[w++] = 0xC0;
    return w;
}

/* frameDone: ver 1, message, request, a length that matches, and a good CRC. */
static void frame_done(const serial_link_t *link, const serial_link_env_t *env)
{
    const uint8_t *b = link->body;
    if (link->len < 8 || b[0] != 1 || b[1] != 1 || b[3] != 0) {
        return;
    }
    const size_t len = (size_t)(b[4] | (b[5] << 8));
    if (link->len != len + 8) {
        return;
    }
    const uint16_t crc = (uint16_t)(b[6 + len] | (b[7 + len] << 8));
    if (serial_link_crc16(b, 6 + len) != crc || !message_is(b + 6, len, "hello")) {
        return;
    }
    uint8_t wire[6 + MAX_JSON + 2 + 16]; /* the JSON is ASCII, so only header and CRC bytes get escaped */
    const size_t w = serial_link_hello(b[2], env, wire, sizeof wire);
    if (w > 0 && env->send != NULL) {
        env->send(env->ctx, wire, w);
    }
}

/* frameOpen */
static void frame_open(serial_link_t *link)
{
    link->state = RX_FRAME;
    link->len = 0;
    link->bad = false;
}

/* textByte */
static void text_byte(serial_link_t *link, const serial_link_env_t *env, uint8_t c, serial_cmds_t *cmds)
{
    switch (c) {
    case 's':
        cmds->stop = true;
        break;
    case 'g':
        cmds->start = true;
        break;
    case '+':
        cmds->steps++;
        break;
    case '-':
        cmds->steps--;
        break;
    default:
        break;
    }
    if (c == '\r' || c == '\n') {
        link->line[link->line_len] = '\0';
        if (strcmp(link->line, "id") == 0 && env->print_identity != NULL) {
            env->print_identity(env->ctx);
        }
        link->line_len = 0;
    } else if (link->line_len < sizeof link->line - 1) {
        link->line[link->line_len++] = (char)c;
    }
}

/* serialByte */
static void serial_byte(serial_link_t *link, const serial_link_env_t *env, uint8_t c, uint32_t now_ms,
                        serial_cmds_t *cmds)
{
    link->last_ms = now_ms;
    if (link->state == RX_TEXT) {
        if (c == 0xC0) {
            frame_open(link);
        } else {
            text_byte(link, env, c, cmds);
        }
        return;
    }
    if (c == 0xC0) { /* ends the frame in progress (a dangling escape spoils it) and opens the next */
        if (link->state == RX_FRAME && !link->bad && link->len > 0) {
            frame_done(link, env);
        }
        frame_open(link);
        return;
    }
    if (link->state == RX_ESCAPE) {
        link->state = RX_FRAME;
        if (c == 0xDC) {
            c = 0xC0;
        } else if (c == 0xDD) {
            c = 0xDB;
        } else {
            link->bad = true;
        }
    } else if (c == 0xDB) {
        link->state = RX_ESCAPE;
        return;
    }
    if (link->len < sizeof link->body) {
        link->body[link->len++] = c;
    } else {
        link->bad = true;
    }
}

/* pollSerial */
void serial_link_feed(serial_link_t *link, const serial_link_env_t *env, const uint8_t *data, size_t n,
                      uint32_t now_ms, serial_cmds_t *cmds)
{
    /* Back to text once the line has been quiet for 500 ms. Only when nothing is waiting: after a long connect, the
     * rest of a frame is still in the buffer. */
    if (n == 0 && link->state != RX_TEXT && now_ms - link->last_ms > QUIET_MS) {
        link->state = RX_TEXT;
    }
    for (size_t i = 0; i < n; i++) {
        serial_byte(link, env, data[i], now_ms, cmds);
    }
}
