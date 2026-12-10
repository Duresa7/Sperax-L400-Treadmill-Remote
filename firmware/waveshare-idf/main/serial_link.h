/* What the remote reads from its USB serial port, ported from firmware/waveshare-remote/src/main.cpp:
 *
 *   g=start  s=stop  +  -       one-letter commands, the same as on the touch screen
 *   id                          the line "id" prints the identity line, which is also printed at boot:
 *                                 L400-REMOTE <version> <board>      e.g. "L400-REMOTE 0.2.0 waveshare-5b"
 *   OpenTouchDeck's probe       a link-v1 "hello" frame gets a valid hello reply whose product is "l400-remote",
 *                               so OpenTouchDeck sees another firmware here and doesn't offer to install over it.
 *
 * A link-v1 frame (schema/protocol/link-v1.md in github.com/Duresa7/OpenTouchDeck) is 0xC0, body, 0xC0, with 0xC0 and
 * 0xDB inside the body sent as DB DC and DB DD. Body: ver 1, type 1 (message), seq, flags (0 request, 1 response),
 * u16le payload length, JSON payload, u16le CRC-16/CCITT-FALSE of all bytes before it.
 * Nobody types 0xC0, so after one everything is frame data until the line has been quiet for 500 ms, even bytes a deck
 * would take as text. Binary never reaches the one-letter commands: a probe, or any other program's framing, can't
 * START or STOP the belt.
 *
 * Plain C with no ESP-IDF calls, so test/test_serial_link.c runs it on the build machine.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* What a reply needs from the firmware around it. */
typedef struct {
    const char *version;           /* L400_VERSION */
    const char *board;             /* "waveshare-5b" */
    const char *elf_sha256;        /* this build's ELF SHA-256, in hex */
    const char *running_partition; /* the label of the partition it runs from */
    void (*print_identity)(void *ctx);
    /* Sends a whole frame in one write, so a log line can't land inside it. */
    void (*send)(void *ctx, const uint8_t *data, size_t len);
    void *ctx;
} serial_link_env_t;

/* The one-letter commands one read brought in. */
typedef struct {
    bool stop;
    bool start;
    int steps;
} serial_cmds_t;

typedef struct {
    uint8_t state;
    uint8_t body[64]; /* a hello request is 21 bytes; longer frames are read and dropped */
    size_t len;
    bool bad; /* overflow or bad escape: the frame is dropped */
    uint32_t last_ms;
    char line[8]; /* a longer line is cut short, so it can't match "id" */
    size_t line_len;
} serial_link_t;

void serial_link_init(serial_link_t *link);

/* Feeds the bytes one loop read from the port (`n` may be 0) and adds the commands they hold to `cmds`. */
void serial_link_feed(serial_link_t *link, const serial_link_env_t *env, const uint8_t *data, size_t n,
                      uint32_t now_ms, serial_cmds_t *cmds);

/* Builds the hello reply frame for request `seq` into `out`. Returns its length, or 0 when it doesn't fit. */
size_t serial_link_hello(uint8_t seq, const serial_link_env_t *env, uint8_t *out, size_t cap);

/* CRC-16/CCITT-FALSE. */
uint16_t serial_link_crc16(const uint8_t *p, size_t n);

#ifdef __cplusplus
}
#endif
