/* See central.h.
 *
 * Threads: the NimBLE host task runs every callback here. The app task starts one GATT procedure at a time and waits
 * for it on `done`. Each procedure carries an id as its callback argument, and a callback only reports to the app
 * task when that id is the one it waits for, so a callback that arrives after a timeout changes nothing.
 */
#include "central.h"
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"

#define UUID_FTMS 0x1826
#define UUID_CCCD 0x2902
/* NimBLE fails a GATT procedure after 30 s and a dropped link within the 2.56 s supervision timeout, so this cap is
 * only a backstop. */
#define OP_TIMEOUT_MS 10000
#define DISCONNECT_WAIT_MS 1000
#define EVENT_QUEUE_LEN 32
#define HIT_PREFIX_MAX 24
#define HIT_NAME_MAX 32

static const char *TAG = "central";

static const uint16_t CHR_UUIDS[CENTRAL_CHR_COUNT] = {
    [CENTRAL_CHR_CP] = 0x2AD9,
    [CENTRAL_CHR_DATA] = 0x2ACD,
    [CENTRAL_CHR_STATUS] = 0x2ADA,
    [CENTRAL_CHR_TRAINING] = 0x2AD3,
    [CENTRAL_CHR_SPEED_RANGE] = 0x2AD4,
};

typedef struct {
    uint16_t def;
    uint16_t val; /* 0 when the service has no such characteristic */
    uint16_t end; /* last handle that belongs to it: its descriptors sit between val and end */
} chr_info_t;

static struct {
    atomic_bool synced;
    uint8_t own_addr_type;
    QueueHandle_t events;
    atomic_uint seen;
    atomic_uint conn; /* BLE_HS_CONN_HANDLE_NONE without a link */
    atomic_uint link; /* the current link's number, 0 without one */
    uint32_t links;   /* links so far; only the host task counts them */
    SemaphoreHandle_t gone;

    /* Everything below is shared between the tasks under `lock`. */
    portMUX_TYPE lock;
    bool hit;
    ble_addr_t hit_addr;
    char hit_name[HIT_NAME_MAX];
    char prefix[HIT_PREFIX_MAX];
    size_t prefix_len;

    SemaphoreHandle_t done;
    uint32_t next_op;
    uint32_t op;       /* the procedure the app task waits for, 0 for none */
    uint32_t finished; /* the last procedure that reported */
    int status;
    bool svc_found;
    uint16_t svc_start, svc_end;
    chr_info_t chr[CENTRAL_CHR_COUNT];
    int open_chr; /* the characteristic whose end handle the next one decides, or -1 */
    uint16_t cccd;
    uint8_t rx[CENTRAL_EV_MAX_DATA];
    size_t rx_len;
} s = {
    .lock = portMUX_INITIALIZER_UNLOCKED,
    .open_chr = -1,
};

#define OP_ARG(op) ((void *)(uintptr_t)(op))

/* ---------------- One GATT procedure at a time ---------------- */

static uint32_t op_begin(void)
{
    xSemaphoreTake(s.done, 0); /* a give from a procedure that already timed out */
    portENTER_CRITICAL(&s.lock);
    s.next_op = s.next_op == UINT32_MAX ? 1 : s.next_op + 1;
    s.op = s.next_op;
    const uint32_t op = s.op;
    portEXIT_CRITICAL(&s.lock);
    return op;
}

/* Call with `lock` held. */
static bool op_current(const void *arg)
{
    return s.op != 0 && (uint32_t)(uintptr_t)arg == s.op;
}

/* Host task: the procedure `arg` ended with `status`. */
static void op_finish(const void *arg, int status)
{
    portENTER_CRITICAL(&s.lock);
    const bool mine = op_current(arg);
    if (mine) {
        s.status = status;
        s.finished = s.op;
    }
    portEXIT_CRITICAL(&s.lock);
    if (mine) {
        xSemaphoreGive(s.done);
    }
}

/* App task: waits for the procedure `op`. Returns its status, or BLE_HS_ETIMEOUT. */
static int op_wait(uint32_t op, uint32_t timeout_ms)
{
    const TickType_t start = xTaskGetTickCount();
    const TickType_t limit = pdMS_TO_TICKS(timeout_ms);
    for (;;) {
        const TickType_t waited = xTaskGetTickCount() - start;
        if (waited >= limit || xSemaphoreTake(s.done, limit - waited) != pdTRUE) {
            portENTER_CRITICAL(&s.lock);
            s.op = 0; /* whatever it reports later is stale */
            portEXIT_CRITICAL(&s.lock);
            ESP_LOGW(TAG, "GATT procedure timed out");
            return BLE_HS_ETIMEOUT;
        }
        portENTER_CRITICAL(&s.lock);
        const bool ok = s.finished == op;
        const int status = s.status;
        portEXIT_CRITICAL(&s.lock);
        if (ok) {
            return status;
        }
    }
}

static int done_status(const struct ble_gatt_error *error)
{
    return error->status == BLE_HS_EDONE ? 0 : error->status;
}

/* ---------------- Host ---------------- */

static void on_sync(void)
{
    ble_hs_util_ensure_addr(0);
    if (ble_hs_id_infer_auto(0, &s.own_addr_type) != 0) {
        ESP_LOGE(TAG, "no usable Bluetooth address");
        return;
    }
    atomic_store(&s.synced, true);
}

static void on_reset(int reason)
{
    atomic_store(&s.synced, false);
    ESP_LOGW(TAG, "host reset, reason %d", reason);
}

static void host_task(void *param)
{
    (void)param;
    nimble_port_run();
    nimble_port_freertos_deinit();
}

esp_err_t central_init(void)
{
    s.events = xQueueCreate(EVENT_QUEUE_LEN, sizeof(central_event_t));
    s.done = xSemaphoreCreateBinary();
    s.gone = xSemaphoreCreateBinary();
    if (s.events == NULL || s.done == NULL || s.gone == NULL) {
        return ESP_ERR_NO_MEM;
    }
    atomic_store(&s.conn, BLE_HS_CONN_HANDLE_NONE);

    esp_err_t err = nimble_port_init();
    if (err != ESP_OK) {
        return err;
    }
    ble_hs_cfg.sync_cb = on_sync;
    ble_hs_cfg.reset_cb = on_reset;
    /* No device name: it lives in the GAP service of a GATT server, which a central-only NimBLE leaves out. The
     * Arduino build names itself "L400-Remote", but as a central it never shows that name to anyone. */
    nimble_port_freertos_init(host_task);
    return ESP_OK;
}

/* ---------------- Scanning ---------------- */

static int scan_event(struct ble_gap_event *event, void *arg)
{
    (void)arg;
    if (event->type != BLE_GAP_EVENT_DISC) {
        return 0;
    }
    atomic_fetch_add(&s.seen, 1);

    struct ble_hs_adv_fields fields;
    if (ble_hs_adv_parse_fields(&fields, event->disc.data, event->disc.length_data) != 0 || fields.name == NULL) {
        return 0;
    }
    portENTER_CRITICAL(&s.lock);
    if (!s.hit && fields.name_len >= s.prefix_len && memcmp(fields.name, s.prefix, s.prefix_len) == 0) {
        s.hit_addr = event->disc.addr;
        size_t i = 0;
        for (; i < fields.name_len && i < sizeof s.hit_name - 1; i++) {
            const char ch = (char)fields.name[i];
            s.hit_name[i] = ch >= 0x20 && ch < 0x7F ? ch : '?'; /* printable ASCII only, for the log */
        }
        s.hit_name[i] = '\0';
        s.hit = true;
    }
    portEXIT_CRITICAL(&s.lock);
    return 0;
}

bool central_scan_start(const char *prefix, uint32_t duration_ms)
{
    if (!atomic_load(&s.synced)) {
        return false;
    }
    portENTER_CRITICAL(&s.lock);
    s.prefix_len = strnlen(prefix, sizeof s.prefix - 1);
    memcpy(s.prefix, prefix, s.prefix_len);
    portEXIT_CRITICAL(&s.lock);

    /* Active, 100 ms interval and 99 ms window, as the Arduino build sets NimBLE-Arduino's scan. */
    const struct ble_gap_disc_params params = {
        .itvl = BLE_GAP_SCAN_ITVL_MS(100),
        .window = BLE_GAP_SCAN_WIN_MS(99),
        .filter_duplicates = 1,
    };
    return ble_gap_disc(s.own_addr_type, (int32_t)duration_ms, &params, scan_event, NULL) == 0;
}

bool central_scanning(void)
{
    return ble_gap_disc_active() != 0;
}

void central_scan_stop(void)
{
    if (ble_gap_disc_active()) {
        ble_gap_disc_cancel();
    }
}

bool central_take_hit(ble_addr_t *addr, char *name, size_t name_len)
{
    portENTER_CRITICAL(&s.lock);
    const bool hit = s.hit;
    if (hit) {
        *addr = s.hit_addr;
        strlcpy(name, s.hit_name, name_len);
        s.hit = false;
    }
    portEXIT_CRITICAL(&s.lock);
    return hit;
}

uint32_t central_take_seen(void)
{
    return atomic_exchange(&s.seen, 0);
}

void central_addr_str(const ble_addr_t *addr, char out[18])
{
    const uint8_t *v = addr->val; /* little endian */
    snprintf(out, 18, "%02x:%02x:%02x:%02x:%02x:%02x", v[5], v[4], v[3], v[2], v[1], v[0]);
}

/* ---------------- Connection ---------------- */

static void queue_event(const central_event_t *ev)
{
    if (xQueueSend(s.events, ev, 0) != pdTRUE) {
        ESP_LOGW(TAG, "event queue full, dropped kind %d", ev->kind);
    }
}

static void on_notify(const struct ble_gap_event *event)
{
    const uint16_t handle = event->notify_rx.attr_handle;
    central_event_t ev = { .link = atomic_load(&s.link) };
    if (handle == s.chr[CENTRAL_CHR_CP].val) {
        ev.kind = CENTRAL_EV_CP;
    } else if (handle == s.chr[CENTRAL_CHR_DATA].val) {
        ev.kind = CENTRAL_EV_DATA;
    } else if (handle == s.chr[CENTRAL_CHR_STATUS].val) {
        ev.kind = CENTRAL_EV_STATUS;
    } else {
        return;
    }
    uint16_t len = OS_MBUF_PKTLEN(event->notify_rx.om);
    if (len > sizeof ev.data) {
        len = sizeof ev.data;
    }
    if (os_mbuf_copydata(event->notify_rx.om, 0, len, ev.data) != 0) {
        return;
    }
    ev.len = (uint8_t)len;
    queue_event(&ev);
}

static int gap_event(struct ble_gap_event *event, void *arg)
{
    switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status == 0) {
            portENTER_CRITICAL(&s.lock);
            const bool wanted = op_current(arg);
            portEXIT_CRITICAL(&s.lock);
            if (!wanted) {
                /* central_connect gave up on this one already. */
                ble_gap_terminate(event->connect.conn_handle, BLE_ERR_REM_USER_CONN_TERM);
                return 0;
            }
            atomic_store(&s.conn, event->connect.conn_handle);
            atomic_store(&s.link, ++s.links);
        }
        op_finish(arg, event->connect.status);
        return 0;

    case BLE_GAP_EVENT_DISCONNECT: {
        /* Queued before the link reads as gone, so the app task finds the event once it sees that. */
        const central_event_t ev = {
            .kind = CENTRAL_EV_DISCONNECT,
            .link = atomic_load(&s.link),
            .reason = event->disconnect.reason,
        };
        queue_event(&ev);
        atomic_store(&s.link, 0);
        atomic_store(&s.conn, BLE_HS_CONN_HANDLE_NONE);
        xSemaphoreGive(s.gone);
        return 0;
    }

    case BLE_GAP_EVENT_NOTIFY_RX:
        on_notify(event);
        return 0;

    default:
        return 0;
    }
}

bool central_connect(const ble_addr_t *addr, uint32_t timeout_ms)
{
    if (!atomic_load(&s.synced) || atomic_load(&s.conn) != BLE_HS_CONN_HANDLE_NONE) {
        return false;
    }
    const uint32_t op = op_begin();
    if (ble_gap_connect(s.own_addr_type, addr, (int32_t)timeout_ms, NULL, gap_event, OP_ARG(op)) != 0) {
        return false;
    }
    /* NimBLE reports a timeout itself after timeout_ms; this wait only backs that up. */
    if (op_wait(op, timeout_ms + 1000) != 0) {
        ble_gap_conn_cancel();
        return false;
    }
    /* Like NimBLE-Arduino's default: ask for a bigger MTU, without waiting for the answer. */
    ble_gattc_exchange_mtu((uint16_t)atomic_load(&s.conn), NULL, NULL);
    return true;
}

static int on_svc(uint16_t conn, const struct ble_gatt_error *error, const struct ble_gatt_svc *service, void *arg)
{
    (void)conn;
    if (error->status != 0) {
        op_finish(arg, done_status(error));
        return 0;
    }
    portENTER_CRITICAL(&s.lock);
    if (op_current(arg) && !s.svc_found) {
        s.svc_found = true;
        s.svc_start = service->start_handle;
        s.svc_end = service->end_handle;
    }
    portEXIT_CRITICAL(&s.lock);
    return 0;
}

static int on_chr(uint16_t conn, const struct ble_gatt_error *error, const struct ble_gatt_chr *chr, void *arg)
{
    (void)conn;
    if (error->status != 0) {
        op_finish(arg, done_status(error));
        return 0;
    }
    portENTER_CRITICAL(&s.lock);
    if (op_current(arg)) {
        /* Characteristics arrive in handle order, so this one ends the previous one's descriptors. */
        if (s.open_chr >= 0) {
            s.chr[s.open_chr].end = (uint16_t)(chr->def_handle - 1);
            s.open_chr = -1;
        }
        if (chr->uuid.u.type == BLE_UUID_TYPE_16) {
            for (int i = 0; i < CENTRAL_CHR_COUNT; i++) {
                if (CHR_UUIDS[i] == chr->uuid.u16.value && s.chr[i].val == 0) {
                    s.chr[i] = (chr_info_t){ .def = chr->def_handle, .val = chr->val_handle, .end = s.svc_end };
                    s.open_chr = i;
                    break;
                }
            }
        }
    }
    portEXIT_CRITICAL(&s.lock);
    return 0;
}

bool central_discover(void)
{
    const uint16_t conn = (uint16_t)atomic_load(&s.conn);
    if (conn == BLE_HS_CONN_HANDLE_NONE) {
        return false;
    }
    portENTER_CRITICAL(&s.lock);
    s.svc_found = false;
    memset(s.chr, 0, sizeof s.chr);
    s.open_chr = -1;
    portEXIT_CRITICAL(&s.lock);

    uint32_t op = op_begin();
    if (ble_gattc_disc_svc_by_uuid(conn, BLE_UUID16_DECLARE(UUID_FTMS), on_svc, OP_ARG(op)) != 0 ||
        op_wait(op, OP_TIMEOUT_MS) != 0 || !s.svc_found) {
        return false;
    }
    op = op_begin();
    return ble_gattc_disc_all_chrs(conn, s.svc_start, s.svc_end, on_chr, OP_ARG(op)) == 0 &&
           op_wait(op, OP_TIMEOUT_MS) == 0;
}

bool central_has(central_chr_t chr)
{
    return chr < CENTRAL_CHR_COUNT && s.chr[chr].val != 0;
}

static int on_dsc(uint16_t conn, const struct ble_gatt_error *error, uint16_t chr_val_handle,
                  const struct ble_gatt_dsc *dsc, void *arg)
{
    (void)conn;
    (void)chr_val_handle;
    if (error->status != 0) {
        op_finish(arg, done_status(error));
        return 0;
    }
    if (ble_uuid_cmp(&dsc->uuid.u, BLE_UUID16_DECLARE(UUID_CCCD)) == 0) {
        portENTER_CRITICAL(&s.lock);
        if (op_current(arg) && s.cccd == 0) {
            s.cccd = dsc->handle;
        }
        portEXIT_CRITICAL(&s.lock);
    }
    return 0;
}

static int on_read(uint16_t conn, const struct ble_gatt_error *error, struct ble_gatt_attr *attr, void *arg)
{
    (void)conn;
    if (error->status == 0 && attr != NULL) {
        uint8_t value[CENTRAL_EV_MAX_DATA];
        uint16_t len = OS_MBUF_PKTLEN(attr->om);
        if (len > sizeof value) {
            len = sizeof value;
        }
        if (os_mbuf_copydata(attr->om, 0, len, value) == 0) {
            portENTER_CRITICAL(&s.lock);
            if (op_current(arg)) {
                memcpy(s.rx, value, len);
                s.rx_len = len;
            }
            portEXIT_CRITICAL(&s.lock);
        }
    }
    op_finish(arg, error->status);
    return 0;
}

static int on_write(uint16_t conn, const struct ble_gatt_error *error, struct ble_gatt_attr *attr, void *arg)
{
    (void)conn;
    (void)attr;
    op_finish(arg, error->status);
    return 0;
}

static bool write_handle(uint16_t handle, const uint8_t *data, size_t len)
{
    const uint16_t conn = (uint16_t)atomic_load(&s.conn);
    if (conn == BLE_HS_CONN_HANDLE_NONE || handle == 0) {
        return false;
    }
    const uint32_t op = op_begin();
    return ble_gattc_write_flat(conn, handle, data, (uint16_t)len, on_write, OP_ARG(op)) == 0 &&
           op_wait(op, OP_TIMEOUT_MS) == 0;
}

bool central_subscribe(central_chr_t chr, bool notify)
{
    const uint16_t conn = (uint16_t)atomic_load(&s.conn);
    if (conn == BLE_HS_CONN_HANDLE_NONE || !central_has(chr)) {
        return false;
    }
    const chr_info_t info = s.chr[chr];
    uint16_t cccd = 0;
    if (info.end > info.val) {
        const uint32_t op = op_begin();
        portENTER_CRITICAL(&s.lock);
        s.cccd = 0;
        portEXIT_CRITICAL(&s.lock);
        if (ble_gattc_disc_all_dscs(conn, info.val, info.end, on_dsc, OP_ARG(op)) != 0 ||
            op_wait(op, OP_TIMEOUT_MS) != 0) {
            return false;
        }
        cccd = s.cccd;
    }
    if (cccd == 0) {
        return true; /* no CCCD: NimBLE-Arduino counts that as subscribed too */
    }
    const uint8_t value[2] = { notify ? 0x01 : 0x02, 0x00 };
    return write_handle(cccd, value, sizeof value);
}

int central_read(central_chr_t chr, uint8_t *buf, size_t cap)
{
    const uint16_t conn = (uint16_t)atomic_load(&s.conn);
    if (conn == BLE_HS_CONN_HANDLE_NONE || !central_has(chr)) {
        return -1;
    }
    const uint32_t op = op_begin();
    portENTER_CRITICAL(&s.lock);
    s.rx_len = 0;
    portEXIT_CRITICAL(&s.lock);
    if (ble_gattc_read(conn, s.chr[chr].val, on_read, OP_ARG(op)) != 0 || op_wait(op, OP_TIMEOUT_MS) != 0) {
        return -1;
    }
    const size_t len = s.rx_len < cap ? s.rx_len : cap;
    memcpy(buf, s.rx, len);
    return (int)len;
}

bool central_write(central_chr_t chr, const uint8_t *data, size_t len)
{
    return central_has(chr) && write_handle(s.chr[chr].val, data, len);
}

void central_disconnect(void)
{
    const uint16_t conn = (uint16_t)atomic_load(&s.conn);
    if (conn == BLE_HS_CONN_HANDLE_NONE) {
        return;
    }
    xSemaphoreTake(s.gone, 0);
    if (ble_gap_terminate(conn, BLE_ERR_REM_USER_CONN_TERM) == 0) {
        xSemaphoreTake(s.gone, pdMS_TO_TICKS(DISCONNECT_WAIT_MS));
    }
}

uint32_t central_link(void)
{
    return atomic_load(&s.link);
}

bool central_take_event(central_event_t *ev)
{
    return xQueueReceive(s.events, ev, 0) == pdTRUE;
}
