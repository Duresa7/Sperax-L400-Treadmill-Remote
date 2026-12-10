/* NimBLE central for the treadmill, on ESP-IDF's native NimBLE host.
 *
 * Scanning runs in the background: the host task notes the first advertiser whose name starts with the prefix, and
 * the app task takes it. The connect sequence is blocking and runs on the app task, one GATT procedure at a time,
 * the way NimBLE-Arduino does it for firmware/waveshare-remote: connect, find FTMS and its characteristics, subscribe,
 * read, write. Notifications, indications and disconnects go into a queue that the app task drains, so all the
 * remote's state stays on one task.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "host/ble_hs.h"

#ifdef __cplusplus
extern "C" {
#endif

/* The FTMS characteristics the remote uses. */
typedef enum {
    CENTRAL_CHR_CP,          /* 0x2AD9 Fitness Machine Control Point: write, indicate */
    CENTRAL_CHR_DATA,        /* 0x2ACD Treadmill Data: notify */
    CENTRAL_CHR_STATUS,      /* 0x2ADA Fitness Machine Status: notify */
    CENTRAL_CHR_TRAINING,    /* 0x2AD3 Training Status: read */
    CENTRAL_CHR_SPEED_RANGE, /* 0x2AD4 Supported Speed Range: read */
    CENTRAL_CHR_COUNT,
} central_chr_t;

typedef enum {
    CENTRAL_EV_CP,         /* indication on the Control Point */
    CENTRAL_EV_DATA,       /* Treadmill Data */
    CENTRAL_EV_STATUS,     /* Fitness Machine Status */
    CENTRAL_EV_DISCONNECT, /* the link dropped; `reason` says why */
} central_ev_kind_t;

#define CENTRAL_EV_MAX_DATA 32

typedef struct {
    central_ev_kind_t kind;
    uint32_t link;  /* central_link() of the link it came from */
    int reason;     /* CENTRAL_EV_DISCONNECT only: the NimBLE reason code */
    uint8_t len;
    uint8_t data[CENTRAL_EV_MAX_DATA];
} central_event_t;

/* Starts the NimBLE host. NVS must be initialised first (PHY calibration). The host is ready to scan a little later,
 * once it has synced with the controller; until then central_scan_start() returns false. */
esp_err_t central_init(void);

/* ---------------- Scanning (app task) ---------------- */

/* Starts an active scan for `duration_ms`, reporting only names that start with `prefix`. False when the host is not
 * ready yet or a scan or connection attempt is in progress. */
bool central_scan_start(const char *prefix, uint32_t duration_ms);
bool central_scanning(void);
void central_scan_stop(void);

/* Takes the advertiser the scan found, if any: its address and its name (printable ASCII, cut to `name_len - 1`). */
bool central_take_hit(ble_addr_t *addr, char *name, size_t name_len);

/* Advertising reports seen since the last call. */
uint32_t central_take_seen(void);

/* "2b:80:03:70:a6:0f" */
void central_addr_str(const ble_addr_t *addr, char out[18]);

/* ---------------- Connection (app task, blocking) ---------------- */

/* Connects within `timeout_ms`. True once the link is up. */
bool central_connect(const ble_addr_t *addr, uint32_t timeout_ms);

/* Finds the FTMS service and the characteristics the remote uses. False when there is no FTMS service. */
bool central_discover(void);

/* Whether central_discover() found `chr`. */
bool central_has(central_chr_t chr);

/* Turns on notifications (`notify`) or indications by writing the characteristic's CCCD, with response. False when the
 * characteristic cannot notify or indicate, or the write failed. A characteristic with no CCCD counts as subscribed,
 * as in NimBLE-Arduino. */
bool central_subscribe(central_chr_t chr, bool notify);

/* Reads the value into `buf`. Returns its length, or -1. */
int central_read(central_chr_t chr, uint8_t *buf, size_t cap);

/* Writes with response. True when the treadmill acknowledged it. */
bool central_write(central_chr_t chr, const uint8_t *data, size_t len);

/* Drops the link and waits briefly for the controller to confirm. Its disconnect event still arrives. */
void central_disconnect(void);

/* The current link's number, counting from 1 at the first connection; 0 while there is none. */
uint32_t central_link(void);

/* ---------------- Events (app task) ---------------- */

/* Takes the oldest event, without waiting. */
bool central_take_event(central_event_t *ev);

#ifdef __cplusplus
}
#endif
