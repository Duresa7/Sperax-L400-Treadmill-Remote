// L400 walking pad BLE remote - Waveshare ESP32-S3-Touch-LCD-5B (5" 1024x600 touch)
//
// Same FTMS logic as firmware/esp32-remote (start/stop verified on the L400 2026-12-07):
//   START = 07, STOP = 08 01, SET SPEED = 02 <u16 LE, 0.01 mph on the L400>
// Request Control (00) is sent once after connecting, exactly like the verified PC sequence:
// the L400 answers "failed" (04) but then obeys START. Without it, START is not acted on.
//
// Screen: STOP is the biggest button and is always visible. START, SPEED -/+ (hold to
// repeat), live speed / target / time / distance. If the link drops while the belt runs,
// a red warning covers the readout; the remote reconnects and immediately sends STOP.
// Speed is clamped to the range the treadmill reports in Supported Speed Range (0x2AD4);
// the L400's 0.6-3.8 mph is the fallback if that read fails.
//
// Threads: LVGL runs in its own task (lvgl_v8_port). Touch callbacks only queue requests;
// loop() does all BLE work and pushes state to the screen under the LVGL lock.
//
// Serial (115200) also accepts: g=start  s=stop  +  -
// and the line "id", which prints the identity line "L400-REMOTE <version> waveshare-5b".

#include <Arduino.h>
#include <NimBLEDevice.h>
#include <atomic>
#include <esp_app_desc.h>
#include <esp_ota_ops.h>
#include <esp_display_panel.hpp>
#include <lvgl.h>
#include "lvgl_v8_port.h"

using namespace esp_panel::drivers;
using namespace esp_panel::board;

// ---------------- Treadmill ----------------
static const char *NAME_PREFIX = "SPERAX_L400";
static const NimBLEUUID UUID_FTMS((uint16_t)0x1826);
static const NimBLEUUID UUID_DATA((uint16_t)0x2ACD);
static const NimBLEUUID UUID_CP((uint16_t)0x2AD9);
static const NimBLEUUID UUID_STATUS((uint16_t)0x2ADA);
static const NimBLEUUID UUID_TRAINING((uint16_t)0x2AD3);
static const NimBLEUUID UUID_SPEED_RANGE((uint16_t)0x2AD4);

// Fallback speed range: what the L400 reports (60-380 step 10 = 0.6-3.8 mph).
static const uint16_t RAW_MIN = 60, RAW_MAX = 380, RAW_STEP = 10;

// Speed range in use (raw units: 0.01 mph or 0.01 km/h). Read from 0x2AD4 on every connect.
static uint16_t rangeMin = RAW_MIN, rangeMax = RAW_MAX, rangeStep = RAW_STEP;
static bool unitKmh = false;       // anything but the L400's 60-380 is taken as km/h (FTMS spec)
static bool rangeUnusual = false;  // ...and flagged so the user checks the treadmill's display

// ---------------- State (written from BLE callbacks) ----------------
static NimBLEClient *client = nullptr;
static NimBLERemoteCharacteristic *chCP = nullptr;
static volatile bool connected = false;
static volatile bool running = false;  // belt started/starting per machine status
static volatile bool lostWhileRunning = false;
static volatile uint16_t speedRaw = 0;
static volatile uint32_t distanceM = 0;
static volatile uint16_t elapsedS = 0;
static volatile uint16_t devTarget = 0;  // from Machine Status 0x05
static volatile bool devTargetNew = false;
static volatile int refusedOp = -1, refusedCode = 0;  // last CP command the treadmill refused
static volatile uint32_t refusedAt = 0;

static uint16_t targetRaw = RAW_MIN;
static uint16_t clampSpeed(int raw) { return (uint16_t)constrain(raw, (int)rangeMin, (int)rangeMax); }
static bool speedDirty = false;        // target changed, needs sending
static bool applyTargetOnRun = false;  // send preset once the belt is moving
static uint32_t lastSpeedSendMs = 0, lastUserSpeedMs = 0;

// ---------------- Requests from the touch screen (LVGL task -> loop) ----------------
static std::atomic<bool> reqStop{false}, reqStart{false};
static std::atomic<int> reqSteps{0};

// ---------------- BLE callbacks ----------------
class ClientCB : public NimBLEClientCallbacks {
  void onDisconnect(NimBLEClient *c, int reason) override {
    connected = false;
    chCP = nullptr;
    if (running) lostWhileRunning = true;
    Serial.printf("!! BLE disconnected (reason %d)%s\n", reason,
                  running ? " WHILE RUNNING - will reconnect and STOP" : "");
  }
};
static ClientCB clientCB;

static void onCP(NimBLERemoteCharacteristic *, uint8_t *d, size_t n, bool) {
  if (n >= 3 && d[0] == 0x80) {
    if (d[1] == 0x08 && d[2] == 0x04) running = false;  // STOP rejected = already stopped
    if (d[1] == 0x07) running = d[2] == 0x01;            // START confirmed (or refused)
    if (d[2] != 0x01 && d[1] != 0x00 && !(d[1] == 0x08 && d[2] == 0x04)) {
      refusedOp = d[1]; refusedCode = d[2]; refusedAt = millis();
    }
    Serial.printf("   CP reply op=0x%02X result=0x%02X%s\n", d[1], d[2], d[2] == 1 ? " ok" : "");
  }
}

static void onStatus(NimBLERemoteCharacteristic *, uint8_t *d, size_t n, bool) {
  if (!n) return;
  switch (d[0]) {
    case 0x04: running = true; break;                         // started by user
    case 0x01: case 0x02: case 0x03: running = false; break;  // reset / stopped / safety key
    case 0x05:                                                // target speed changed (u16)
      if (n >= 3) { devTarget = d[1] | (d[2] << 8); devTargetNew = true; }
      break;
  }
  Serial.printf("   status 0x%02X -> %s\n", d[0], running ? "RUNNING" : "STOPPED");
}

static void onData(NimBLERemoteCharacteristic *, uint8_t *d, size_t n, bool) {
  if (n < 2) return;
  uint16_t flags = d[0] | (d[1] << 8);
  size_t i = 2;
  auto has = [&](size_t k) { return i + k <= n; };
  if (!(flags & 0x0001)) { if (!has(2)) return; speedRaw = d[i] | (d[i + 1] << 8); i += 2; }
  if (flags & 0x0002) i += 2;  // average speed
  if (flags & 0x0004) { if (!has(3)) return; distanceM = d[i] | (d[i + 1] << 8) | (d[i + 2] << 16); i += 3; }
  if (flags & 0x0008) i += 4;  // incline + ramp
  if (flags & 0x0010) i += 4;  // elevation gain
  if (flags & 0x0020) i += 1;  // inst pace
  if (flags & 0x0040) i += 1;  // avg pace
  if (flags & 0x0080) i += 5;  // energy
  if (flags & 0x0100) i += 1;  // heart rate
  if (flags & 0x0200) i += 1;  // METs
  if (flags & 0x0400) { if (!has(2)) return; elapsedS = d[i] | (d[i + 1] << 8); i += 2; }
}

// ---------------- Speed range ----------------
// Supported Speed Range (0x2AD4): min, max, step as u16 LE. 60-380 is the L400's mph firmware;
// anything else is taken as km/h per the FTMS spec and flagged. A failed or nonsensical read
// (too short, zero min, max <= min, zero step) keeps the L400 fallback.
static void applySpeedRange(const uint8_t *d, size_t n) {
  uint16_t oldMin = rangeMin;
  uint16_t mn = 0, mx = 0, st = 0;
  if (d && n >= 6) { mn = d[0] | (d[1] << 8); mx = d[2] | (d[3] << 8); st = d[4] | (d[5] << 8); }
  bool valid = mn > 0 && mx > mn && st > 0;
  if (valid) {
    rangeMin = mn; rangeMax = mx; rangeStep = st < 10 ? 10 : st;  // 0.1 is the smallest step shown
    unitKmh = rangeUnusual = !(mn == RAW_MIN && mx == RAW_MAX);
  } else {
    rangeMin = RAW_MIN; rangeMax = RAW_MAX; rangeStep = RAW_STEP;
    unitKmh = rangeUnusual = false;
  }
  // An untouched target follows the new minimum; anything else is clamped into the range.
  targetRaw = targetRaw == oldMin ? rangeMin : clampSpeed(targetRaw);
  Serial.printf("Speed range %u-%u step %u (%s): %s%s\n", rangeMin, rangeMax, rangeStep,
                valid ? "treadmill" : "fallback", unitKmh ? "km/h" : "mph",
                rangeUnusual ? " - looks unusual, check the treadmill's display" : "");
}

// ---------------- Measurement mode ----------------
// Built only with -DL400_MEASURE=1 (env:waveshare-5b-measure). Prints the same MEASURE lines as the ESP-IDF
// prototype's main/measure.c (firmware/waveshare-idf), so the two can be compared on the same board; keep the two in
// step: main/measure.h there lists what each line holds. See docs/firmware-measurements.md. Times are esp_timer's,
// which starts with the app in both builds. The LVGL-task hooks only record; loop() prints, so printing never delays a
// frame.
#ifndef L400_MEASURE
#define L400_MEASURE 0
#endif
#if L400_MEASURE
#include <esp_heap_caps.h>
#include <esp_image_format.h>
#include <esp_random.h>
#include <esp_timer.h>
#include <inttypes.h>

static const uint32_t MEASURE_STATUS_EVERY_MS = 10000;
static std::atomic<bool> mUiBuilt{false};
static std::atomic<uint32_t> mFirstFrameMs{0};  // 0 until the first frame that shows the main screen
static std::atomic<uint32_t> mTouchUs{0};       // the latest touch-to-display time not printed yet, 0 for none
// loop() only.
static uint32_t mBootId = 0;
static uint32_t mDisplayMs = 0, mBleMs = 0, mFoundMs = 0, mConnectedMs = 0, mConnects = 0, mAppSize = 0;
static uint32_t mLastStatusMs = 0;
static bool mFirstStatusPrinted = false;
// LVGL task only.
static bool mWasPressed = false, mArmed = false;
static int64_t mPressUs = 0, mArmedFrom = 0;
static void (*mFlushOrig)(lv_disp_drv_t *, const lv_area_t *, lv_color_t *) = nullptr;
static void (*mReadOrig)(lv_indev_drv_t *, lv_indev_data_t *) = nullptr;

static void measurePrefix(const char *event) {
  Serial.printf("MEASURE build=arduino boot=%08" PRIx32 " event=%s", mBootId, event);
}

static uint32_t measureAppSize() {
  const esp_partition_t *part = esp_ota_get_running_partition();
  if (!part) return 0;
  const esp_partition_pos_t pos = {part->address, part->size};
  esp_image_metadata_t meta;
  return esp_image_get_metadata(&pos, &meta) == ESP_OK ? meta.image_len : 0;
}

static void measureStatus(uint32_t now) {
  mLastStatusMs = now;
  measurePrefix("status");
  Serial.printf(" t_ms=%" PRIu32 " first_frame_ms=%" PRIu32 " display_ms=%" PRIu32 " ble_ms=%" PRIu32
                " connected_ms=%" PRIu32 " app_size=%" PRIu32,
                now, (uint32_t)mFirstFrameMs, mDisplayMs, mBleMs, mConnectedMs, mAppSize);
  Serial.printf(" internal_free=%u internal_min=%u internal_largest=%u dma_free=%u dma_min=%u psram_free=%u",
                (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
                (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
                (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL),
                (unsigned)heap_caps_get_free_size(MALLOC_CAP_DMA), (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_DMA),
                (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
  Serial.printf(" touch_poll_ms=%d refr_period_ms=%d\n", LV_INDEV_DEF_READ_PERIOD, LV_DISP_DEF_REFR_PERIOD);
}

static void measureStart() { mBootId = esp_random(); }

// "display" or "ble": when that part of the boot finished.
static void measureStage(const char *name) {
  if (name[0] == 'd') {
    mDisplayMs = millis();
  } else {
    mBleMs = millis();
  }
}

// The port's flush callback, then: a frame is done when the last area of a refresh has been handed to the panel.
static void measureFlush(lv_disp_drv_t *drv, const lv_area_t *area, lv_color_t *map) {
  bool last = lv_disp_flush_is_last(drv);  // read first: lv_disp_flush_ready() in the port clears it
  mFlushOrig(drv, area, map);
  if (!last) return;
  int64_t now = esp_timer_get_time();
  if (mUiBuilt && mFirstFrameMs == 0) mFirstFrameMs = now / 1000 > 0 ? (uint32_t)(now / 1000) : 1;
  if (mArmed) {
    mArmed = false;
    int64_t us = now - mArmedFrom;
    mTouchUs = us > 0 ? (uint32_t)us : 1;
  }
}

// The port's touch read, then: note when a press begins.
static void measureRead(lv_indev_drv_t *drv, lv_indev_data_t *data) {
  mReadOrig(drv, data);
  bool pressed = data->state == LV_INDEV_STATE_PRESSED;
  if (pressed && !mWasPressed) mPressUs = esp_timer_get_time();
  mWasPressed = pressed;
}

// A press that changes how a button looks starts a touch-to-display measurement.
static void measureOnPressed(lv_event_t *) {
  mArmed = true;
  mArmedFrom = mPressUs;
}

// With the LVGL lock held, after lvgl_port_init(): wraps the port's flush and touch read callbacks.
static void measureHook() {
  lv_disp_t *disp = lv_disp_get_default();
  if (disp && disp->driver->flush_cb) {
    mFlushOrig = disp->driver->flush_cb;
    disp->driver->flush_cb = measureFlush;
  }
  lv_indev_t *indev = lv_indev_get_next(nullptr);
  if (indev && indev->driver->read_cb) {
    mReadOrig = indev->driver->read_cb;
    indev->driver->read_cb = measureRead;
  }
}

static void measureFound(uint32_t now) { mFoundMs = now; }

static void measureConnected(uint32_t now) {
  mConnects++;
  if (mConnectedMs == 0) mConnectedMs = now;
  measurePrefix("connect");
  Serial.printf(" found_ms=%" PRIu32 " connected_ms=%" PRIu32 " connect_ms=%" PRIu32 " count=%" PRIu32 "\n", mFoundMs,
                now, now - mFoundMs, mConnects);
  measureStatus(now);
}

// From loop(): prints what the hooks recorded, and the status line when it is due.
static void measurePoll(uint32_t now) {
  uint32_t touch = mTouchUs.exchange(0);
  if (touch) {
    measurePrefix("touch");
    Serial.printf(" touch_us=%" PRIu32 "\n", touch);
  }
  if (!mFirstStatusPrinted && mFirstFrameMs != 0) {
    mFirstStatusPrinted = true;
    mAppSize = measureAppSize();
    measureStatus(now);
  } else if (now - mLastStatusMs >= MEASURE_STATUS_EVERY_MS) {
    measureStatus(now);
  }
}
#endif  // L400_MEASURE

// ---------------- Scan (in the background) ----------------
// NimBLE scans in its own task, in 1.5 s windows that loop() restarts. The callback only notes
// the first SPERAX_L400_ advertiser; loop() then stops the scan and connects. Nothing here
// blocks loop(), so the screen and the serial port keep working while it searches.
static const uint32_t SCAN_WINDOW_MS = 1500, CONNECT_RETRY_MS = 500;
static std::atomic<bool> scanHit{false};  // set once scanAddr/scanName hold a treadmill
static NimBLEAddress scanAddr;
static char scanName[32];
static std::atomic<uint32_t> scanSeen{0};  // advertisers seen, for the "Searching" log
static uint32_t nextScanMs = 0;

class ScanCB : public NimBLEScanCallbacks {
  void onDiscovered(const NimBLEAdvertisedDevice *) override { scanSeen++; }
  void onResult(const NimBLEAdvertisedDevice *d) override {
    if (scanHit.load(std::memory_order_acquire)) return;  // loop() hasn't taken the last one yet
    std::string name = d->getName();
    if (name.rfind(NAME_PREFIX, 0) != 0) return;
    scanAddr = d->getAddress();
    size_t i = 0;
    for (; i < name.size() && i < sizeof scanName - 1; i++) {
      char ch = name[i];
      scanName[i] = ch >= 0x20 && ch < 0x7F ? ch : '?';  // printable ASCII only, for the log
    }
    scanName[i] = '\0';
    scanHit.store(true, std::memory_order_release);
  }
};
static ScanCB scanCB;

static void scanInit() {
  NimBLEScan *scan = NimBLEDevice::getScan();
  scan->setScanCallbacks(&scanCB);
  scan->setActiveScan(true);  // the name can be in the scan response
  scan->setInterval(100);
  scan->setWindow(99);
  scan->setMaxResults(0);  // callbacks only: nothing piles up while it scans
}

// ---------------- Connection ----------------
static bool connectTreadmill(const NimBLEAddress &addr) {
  Serial.printf("Found %s (%s), connecting...\n", scanName, addr.toString().c_str());

  if (!client) {
    client = NimBLEDevice::createClient();
    client->setClientCallbacks(&clientCB, false);
    client->setConnectTimeout(5000);
  }
  if (!client->connect(addr)) { Serial.println("connect failed"); return false; }

  NimBLERemoteService *svc = client->getService(UUID_FTMS);
  NimBLERemoteCharacteristic *cp = svc ? svc->getCharacteristic(UUID_CP) : nullptr;
  if (!cp || !cp->subscribe(false, onCP)) {  // indications must be on before CP writes
    Serial.println("no FTMS control point?");
    client->disconnect();
    return false;
  }
  if (auto *c = svc->getCharacteristic(UUID_DATA)) c->subscribe(true, onData);
  if (auto *c = svc->getCharacteristic(UUID_STATUS)) c->subscribe(true, onStatus);
  // Learn whether the belt is already active (Training Status 0x01 = Idle).
  if (auto *c = svc->getCharacteristic(UUID_TRAINING)) {
    NimBLEAttValue v = c->readValue();
    if (v.size() >= 2) {
      running = v.data()[1] != 0x01;
      Serial.printf("Training status 0x%02X -> %s\n", v.data()[1], running ? "belt active" : "idle");
    }
  }
  // Supported Speed Range: read only.
  if (auto *c = svc->getCharacteristic(UUID_SPEED_RANGE)) {
    NimBLEAttValue v = c->readValue();
    applySpeedRange(v.data(), v.size());
  } else {
    applySpeedRange(nullptr, 0);
  }
  // Take control the way the PC did (the L400 replies 80 00 04 but needs this before START).
  const uint8_t rc[] = {0x00};
  cp->writeValue(rc, sizeof rc, true);
  delay(100);
  chCP = cp;
  connected = true;
  // If the link dropped during the sequence above, onDisconnect() already ran and cleared
  // `connected`; the line above would undo that and leave a dead link showing as connected (#24).
  // Re-check after setting it, so a drop on either side of the assignment is caught.
  if (!client->isConnected()) {
    connected = false;
    chCP = nullptr;
    Serial.println("link dropped while connecting, scanning again");
    return false;
  }
  Serial.println("Connected.");
  return true;
}

// Called by loop() while disconnected: keeps the scan running, and connects once the scan has
// seen the treadmill. Returns true when it connected.
static bool searchStep(uint32_t now) {
  NimBLEScan *scan = NimBLEDevice::getScan();
  if (scanHit.load(std::memory_order_acquire)) {
    scan->stop();  // a stopped scan calls no more callbacks, so scanAddr is ours to read
    NimBLEAddress addr = scanAddr;
    scanHit.store(false, std::memory_order_release);
#if L400_MEASURE
    measureFound(now);
    if (connectTreadmill(addr)) {
      measureConnected(millis());
      return true;
    }
#else
    if (connectTreadmill(addr)) return true;
#endif
    nextScanMs = millis() + CONNECT_RETRY_MS;
    return false;
  }
  if (scan->isScanning() || (int32_t)(now - nextScanMs) < 0) return false;
  static uint32_t lastLog = 0;
  if (now - lastLog > 10000) {
    lastLog = now;
    Serial.printf("Searching for %s... (%u BLE devices seen)\n", NAME_PREFIX, (unsigned)scanSeen.load());
  }
  scanSeen = 0;
  if (!scan->start(SCAN_WINDOW_MS, false, true)) nextScanMs = now + 100;  // the BLE stack isn't ready yet
  return false;
}

// ---------------- Commands ----------------
static bool cpWrite(const uint8_t *p, size_t n, const char *label) {
  NimBLERemoteCharacteristic *cp = chCP;
  if (!connected || !cp) { Serial.printf("CP %s: not connected\n", label); return false; }
  bool ok = cp->writeValue(p, n, true);
  Serial.printf("CP -> %s %s\n", label, ok ? "" : "WRITE FAILED");
  return ok;
}
static void cmdStop() {
  const uint8_t p[] = {0x08, 0x01};
  cpWrite(p, sizeof p, "STOP");
  speedDirty = applyTargetOnRun = false;
}
static void cmdStart() {
  const uint8_t p[] = {0x07};
  if (cpWrite(p, sizeof p, "START")) {  // running is set when the treadmill confirms
    speedRaw = 0;  // drop stale telemetry from the previous run
    elapsedS = 0;
    distanceM = 0;
    applyTargetOnRun = targetRaw != rangeMin;
  }
}
static void sendSpeed() {
  uint16_t v = clampSpeed(targetRaw);  // never send outside the reported range
  const uint8_t p[] = {0x02, (uint8_t)(v & 0xFF), (uint8_t)(v >> 8)};
  char label[24];
  snprintf(label, sizeof label, "SPEED %d.%d", v / 100, (v % 100) / 10);
  cpWrite(p, sizeof p, label);
}
static void adjustSpeed(int dir) {
  uint16_t nt = clampSpeed((int)targetRaw + dir * (int)rangeStep);
  if (nt == targetRaw) return;  // already at the limit: nothing to send
  targetRaw = nt;
  lastUserSpeedMs = millis();
  // Belt moving: send now. Countdown or stopped: keep as a preset, applied once it moves.
  if (running && speedRaw >= rangeMin) speedDirty = true;
  else if (running) applyTargetOnRun = true;
}

// ---------------- Serial commands and identity ----------------
// Everything waiting on the serial port is read every loop: g=start  s=stop  +  -
// The line "id" prints the identity line, which is also printed at boot:
//   L400-REMOTE <version> <board>      e.g. "L400-REMOTE 0.2.0 waveshare-5b"
// Tools that look for this firmware on a serial port match "L400-REMOTE " at the start of a line.
#ifndef L400_VERSION
#define L400_VERSION "dev"  // firmware/version.py sets the real one
#endif
static const char *BOARD_ID = "waveshare-5b";
static void printIdentity() { Serial.printf("L400-REMOTE %s %s\n", L400_VERSION, BOARD_ID); }

struct SerialCmds {
  bool stop = false, start = false;
  int steps = 0;
};
static void textByte(uint8_t c, SerialCmds &cmd) {
  switch (c) {
    case 's': cmd.stop = true; break;
    case 'g': cmd.start = true; break;
    case '+': cmd.steps++; break;
    case '-': cmd.steps--; break;
    default: break;
  }
  static char line[8];  // a longer line is cut short, so it can't match "id"
  static size_t len = 0;
  if (c == '\r' || c == '\n') {
    line[len] = '\0';
    if (strcmp(line, "id") == 0) printIdentity();
    len = 0;
  } else if (len < sizeof line - 1) {
    line[len++] = (char)c;
  }
}

// ---------------- OpenTouchDeck probe ----------------
// OpenTouchDeck's app looks for its decks by sending a link-v1 "hello" frame to serial ports
// (schema/protocol/link-v1.md in github.com/Duresa7/OpenTouchDeck). A frame is 0xC0, body, 0xC0,
// with 0xC0 and 0xDB inside the body sent as DB DC and DB DD. Body: ver 1, type 1 (message), seq,
// flags (0 request, 1 response), u16le payload length, JSON payload, u16le CRC-16/CCITT-FALSE of
// all bytes before it. We answer {"m":"hello"} with a valid hello reply whose product is
// "l400-remote", so OpenTouchDeck sees another firmware here and doesn't offer to install over it.
// Nobody types 0xC0, so after one everything is frame data until the line has been quiet for
// 500 ms, even bytes a deck would take as text. Binary never reaches the one-letter commands:
// a probe, or any other program's framing, can't START or STOP the belt.
enum class Rx : uint8_t { Text, Frame, Escape };
static Rx rxState = Rx::Text;
static uint8_t rxBody[64];  // a hello request is 21 bytes; longer frames are read and dropped
static size_t rxLen = 0;
static bool rxBad = false;  // overflow or bad escape: the frame is dropped
static uint32_t rxLastMs = 0;

static uint16_t crc16(const uint8_t *p, size_t n) {  // CRC-16/CCITT-FALSE
  uint16_t crc = 0xFFFF;
  while (n--) {
    crc ^= (uint16_t)(*p++ << 8);
    for (int i = 0; i < 8; i++) crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
  }
  return crc;
}

// True when the JSON payload's "m" is `want`.
static bool messageIs(const uint8_t *p, size_t n, const char *want) {
  size_t w = strlen(want);
  for (size_t i = 0; i + 3 <= n; i++) {
    if (p[i] != '"' || p[i + 1] != 'm' || p[i + 2] != '"') continue;
    size_t j = i + 3;
    while (j < n && p[j] == ' ') j++;
    if (j >= n || p[j] != ':') continue;
    for (j++; j < n && p[j] == ' '; j++) {}
    return j + w + 2 <= n && p[j] == '"' && memcmp(p + j + 1, want, w) == 0 && p[j + 1 + w] == '"';
  }
  return false;
}

// The reply carries every field of OpenTouchDeck's hello, so its parser accepts it unchanged:
// sinks, recovery and layout are fixed values, elf_sha256 and running describe this build.
static void sendHello(uint8_t seq) {
  static const size_t MAX_JSON = 320;
  char sha[65] = "";
  esp_app_get_elf_sha256(sha, sizeof sha);
  const esp_partition_t *part = esp_ota_get_running_partition();
  uint8_t body[6 + MAX_JSON + 2];
  int n = snprintf(reinterpret_cast<char *>(body + 6), MAX_JSON,
                   "{\"m\":\"hello\",\"ok\":true,\"product\":\"l400-remote\",\"proto\":1,\"version\":\"%s\","
                   "\"board\":\"%s\",\"elf_sha256\":\"%s\",\"running\":\"%s\",\"sinks\":[],\"recovery\":false,"
                   "\"layout\":\"none\"}",
                   L400_VERSION, BOARD_ID, sha, part ? part->label : "");
  if (n <= 0 || (size_t)n >= MAX_JSON) return;
  body[0] = 1;  // ver
  body[1] = 1;  // message
  body[2] = seq;
  body[3] = 1;  // response
  body[4] = (uint8_t)n;
  body[5] = (uint8_t)(n >> 8);
  uint16_t crc = crc16(body, 6 + n);
  body[6 + n] = (uint8_t)crc;
  body[7 + n] = (uint8_t)(crc >> 8);
  uint8_t wire[sizeof body + 16];  // the JSON is ASCII, so only header and CRC bytes get escaped
  size_t w = 0;
  wire[w++] = 0xC0;
  for (size_t i = 0; i < 8u + n && w + 3 <= sizeof wire; i++) {
    if (body[i] == 0xC0 || body[i] == 0xDB) {
      wire[w++] = 0xDB;
      wire[w++] = body[i] == 0xC0 ? 0xDC : 0xDD;
    } else {
      wire[w++] = body[i];
    }
  }
  wire[w++] = 0xC0;
  Serial.write(wire, w);  // one write, so a log line can't land inside the frame
}

static void frameDone() {
  // ver 1, message, request, a length that matches, and a good CRC.
  if (rxLen < 8 || rxBody[0] != 1 || rxBody[1] != 1 || rxBody[3] != 0) return;
  size_t len = rxBody[4] | (rxBody[5] << 8);
  if (rxLen != len + 8) return;
  uint16_t crc = rxBody[6 + len] | (rxBody[7 + len] << 8);
  if (crc16(rxBody, 6 + len) == crc && messageIs(rxBody + 6, len, "hello")) sendHello(rxBody[2]);
}

static void frameOpen() {
  rxState = Rx::Frame;
  rxLen = 0;
  rxBad = false;
}

static void serialByte(uint8_t c, uint32_t now, SerialCmds &cmd) {
  rxLastMs = now;
  if (rxState == Rx::Text) {
    if (c == 0xC0) frameOpen();
    else textByte(c, cmd);
    return;
  }
  if (c == 0xC0) {  // ends the frame in progress (a dangling escape spoils it) and opens the next
    if (rxState == Rx::Frame && !rxBad && rxLen > 0) frameDone();
    frameOpen();
    return;
  }
  if (rxState == Rx::Escape) {
    rxState = Rx::Frame;
    if (c == 0xDC) c = 0xC0;
    else if (c == 0xDD) c = 0xDB;
    else rxBad = true;
  } else if (c == 0xDB) {
    rxState = Rx::Escape;
    return;
  }
  if (rxLen < sizeof rxBody) rxBody[rxLen++] = c;
  else rxBad = true;
}

static SerialCmds pollSerial(uint32_t now) {
  SerialCmds cmd;
  // Back to text once the line has been quiet for 500 ms. Only when nothing is waiting: after a
  // long connect, the rest of a frame is still in the buffer.
  if (rxState != Rx::Text && Serial.available() <= 0 && now - rxLastMs > 500) rxState = Rx::Text;
  for (int budget = 256; budget > 0 && Serial.available() > 0; budget--) serialByte((uint8_t)Serial.read(), now, cmd);
  return cmd;
}

// ---------------- Screen ----------------
static const lv_color_t C_BG = lv_color_hex(0x0f1318), C_PANEL = lv_color_hex(0x1a2029),
                        C_DIM = lv_color_hex(0x8a96a8), C_TEXT = lv_color_hex(0xf1f4f8),
                        C_GO = lv_color_hex(0x16a34a), C_STOP = lv_color_hex(0xdc2626),
                        C_STEP = lv_color_hex(0x2563eb), C_WARN = lv_color_hex(0xf59e0b),
                        C_OK = lv_color_hex(0x4ade80), C_LOST = lv_color_hex(0x991b1b);

static lv_obj_t *uiStatus, *uiSpeedCap, *uiSpeed, *uiTarget, *uiTime, *uiDist, *uiStart, *uiStartLbl, *uiBanner,
    *uiRangeWarn;

static lv_obj_t *label(lv_obj_t *parent, const char *txt, const lv_font_t *f, lv_color_t c) {
  lv_obj_t *l = lv_label_create(parent);
  lv_label_set_text(l, txt);
  lv_obj_set_style_text_font(l, f, 0);
  lv_obj_set_style_text_color(l, c, 0);
  return l;
}
static lv_obj_t *button(int x, int y, int w, int h, lv_color_t c, const char *txt, lv_event_cb_t cb,
                        void *user = nullptr, lv_obj_t **lblOut = nullptr) {
  lv_obj_t *b = lv_btn_create(lv_scr_act());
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
#if L400_MEASURE
  lv_obj_add_event_cb(b, measureOnPressed, LV_EVENT_PRESSED, nullptr);
#endif
  if (lblOut) *lblOut = l;
  return b;
}

// STOP fires on touch-down (fastest); START needs a full tap (press + release on the button).
static void onStopEv(lv_event_t *e) {
  if (lv_event_get_code(e) == LV_EVENT_PRESSED) reqStop = true;
}
static void onStartEv(lv_event_t *e) {
  if (lv_event_get_code(e) == LV_EVENT_CLICKED) reqStart = true;
}
static void onStepEv(lv_event_t *e) {
  lv_event_code_t c = lv_event_get_code(e);
  if (c == LV_EVENT_PRESSED || c == LV_EVENT_LONG_PRESSED_REPEAT) reqSteps += (int)(intptr_t)lv_event_get_user_data(e);
}

static void buildUi() {
  lv_obj_t *scr = lv_scr_act();
  lv_obj_clear_flag(scr, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_set_style_bg_color(scr, C_BG, 0);

  lv_obj_t *hdr = lv_obj_create(scr);
  lv_obj_set_pos(hdr, 0, 0);
  lv_obj_set_size(hdr, 1024, 64);
  lv_obj_set_style_radius(hdr, 0, 0);
  lv_obj_set_style_border_width(hdr, 0, 0);
  lv_obj_set_style_bg_color(hdr, C_PANEL, 0);
  lv_obj_clear_flag(hdr, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_align(label(hdr, "L400 Remote", &lv_font_montserrat_28, C_TEXT), LV_ALIGN_LEFT_MID, 8, 0);
  uiStatus = label(hdr, "Searching for L400...", &lv_font_montserrat_24, C_WARN);
  lv_obj_align(uiStatus, LV_ALIGN_RIGHT_MID, -8, 0);

  // Left: readout + speed controls
  uiSpeedCap = label(scr, "SPEED  mph", &lv_font_montserrat_20, C_DIM);
  lv_obj_set_pos(uiSpeedCap, 40, 88);
  uiSpeed = label(scr, "--", &lv_font_montserrat_48, C_TEXT);
  lv_obj_set_style_transform_pivot_x(uiSpeed, 0, 0);
  lv_obj_set_style_transform_pivot_y(uiSpeed, 0, 0);
  lv_obj_set_style_transform_zoom(uiSpeed, 512, 0);  // 2x: the largest built-in font is 48 px
  lv_obj_set_pos(uiSpeed, 40, 116);

  button(40, 262, 170, 130, C_STEP, LV_SYMBOL_MINUS, onStepEv, (void *)(intptr_t)-1);
  button(454, 262, 170, 130, C_STEP, LV_SYMBOL_PLUS, onStepEv, (void *)(intptr_t)+1);
  lv_obj_t *t = label(scr, "TARGET", &lv_font_montserrat_20, C_DIM);
  lv_obj_align(t, LV_ALIGN_TOP_LEFT, 332 - 36, 276);
  uiTarget = label(scr, "0.6", &lv_font_montserrat_48, C_TEXT);
  lv_obj_set_width(uiTarget, 240);
  lv_obj_set_style_text_align(uiTarget, LV_TEXT_ALIGN_CENTER, 0);
  lv_obj_set_pos(uiTarget, 212, 314);

  lv_obj_set_pos(label(scr, "TIME", &lv_font_montserrat_20, C_DIM), 40, 430);
  uiTime = label(scr, "0:00", &lv_font_montserrat_48, C_TEXT);
  lv_obj_set_pos(uiTime, 40, 460);
  lv_obj_set_pos(label(scr, "DISTANCE", &lv_font_montserrat_20, C_DIM), 340, 430);
  uiDist = label(scr, "0.00 mi", &lv_font_montserrat_48, C_TEXT);
  lv_obj_set_pos(uiDist, 340, 460);

  // Unusual speed range (not the L400's 60-380): speeds are shown as km/h, so ask for a check.
  // Kept left of x = 640 so it never covers START or STOP.
  uiRangeWarn = label(scr,
                      LV_SYMBOL_WARNING " Unusual speed range: shown as km/h.\n"
                      "Check the treadmill's display. Please report it.",
                      &lv_font_montserrat_20, C_WARN);
  lv_obj_set_width(uiRangeWarn, 600);
  lv_obj_set_pos(uiRangeWarn, 40, 530);
  lv_obj_add_flag(uiRangeWarn, LV_OBJ_FLAG_HIDDEN);

  // Right: START, and STOP as the biggest target on the screen
  uiStart = button(664, 84, 336, 150, C_GO, "START", onStartEv, nullptr, &uiStartLbl);
  button(664, 250, 336, 326, C_STOP, LV_SYMBOL_STOP "  STOP", onStopEv);

  // Link lost mid-run: covers the readout, leaves STOP visible
  uiBanner = lv_obj_create(scr);
  lv_obj_set_pos(uiBanner, 0, 64);
  lv_obj_set_size(uiBanner, 648, 536);
  lv_obj_set_style_radius(uiBanner, 0, 0);
  lv_obj_set_style_border_width(uiBanner, 0, 0);
  lv_obj_set_style_bg_color(uiBanner, C_LOST, 0);
  lv_obj_clear_flag(uiBanner, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_align(label(uiBanner, LV_SYMBOL_WARNING " LINK LOST", &lv_font_montserrat_48, lv_color_white()),
               LV_ALIGN_TOP_LEFT, 16, 40);
  lv_obj_t *msg = label(uiBanner,
                        "The belt may still be running.\n"
                        "Use the treadmill's power switch.\n\n"
                        "Reconnecting to send STOP...",
                        &lv_font_montserrat_32, lv_color_white());
  lv_obj_align(msg, LV_ALIGN_TOP_LEFT, 16, 140);
  lv_obj_add_flag(uiBanner, LV_OBJ_FLAG_HIDDEN);
}

static void fmtMph(char *b, size_t n, uint16_t raw) { snprintf(b, n, "%d.%d", raw / 100, (raw % 100) / 10); }

static void updateUi(uint32_t now) {
  static uint32_t last = 0;
  if (now - last < 150) return;
  last = now;
  static char prev[6][32];
  auto set = [](int i, lv_obj_t *o, const char *s) {
    if (strcmp(prev[i], s)) { strlcpy(prev[i], s, sizeof prev[i]); lv_label_set_text(o, s); }
  };
  char b[32];
  bool conn = connected, run = running, lost = lostWhileRunning && !conn;

  lvgl_port_lock(-1);
  bool refused = conn && refusedOp >= 0 && now - refusedAt < 6000;
  if (!conn) set(0, uiStatus, lost ? "LINK LOST" : "Searching for L400...");
  else if (refused) {
    snprintf(b, sizeof b, "Treadmill refused %s (0x%02X)",
             refusedOp == 0x07 ? "START" : refusedOp == 0x02 ? "SPEED" : refusedOp == 0x08 ? "STOP" : "cmd", refusedCode);
    set(0, uiStatus, b);
  } else set(0, uiStatus, run ? "Connected  -  running" : "Connected");
  lv_obj_set_style_text_color(uiStatus, !conn ? (lost ? C_STOP : C_WARN) : refused ? C_WARN : C_OK, 0);

  if (conn) fmtMph(b, sizeof b, speedRaw); else strlcpy(b, "--", sizeof b);
  set(1, uiSpeed, b);
  set(5, uiSpeedCap, unitKmh ? "SPEED  km/h" : "SPEED  mph");
  fmtMph(b, sizeof b, targetRaw);
  set(2, uiTarget, b);
  uint16_t el = elapsedS;
  snprintf(b, sizeof b, "%d:%02d", el / 60, el % 60);
  set(3, uiTime, b);
  // Distance in the speed unit: hundredths of a mile or of a km.
  uint32_t hm = unitKmh ? (uint32_t)(distanceM / 10UL) : (uint32_t)(distanceM * 100UL / 1609UL);
  snprintf(b, sizeof b, "%lu.%02lu %s", (unsigned long)(hm / 100), (unsigned long)(hm % 100), unitKmh ? "km" : "mi");
  set(4, uiDist, b);

  if (conn && !run) lv_obj_clear_state(uiStart, LV_STATE_DISABLED);
  else lv_obj_add_state(uiStart, LV_STATE_DISABLED);
  lv_label_set_text(uiStartLbl, run ? "RUNNING" : "START");
  if (lost) lv_obj_clear_flag(uiBanner, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_add_flag(uiBanner, LV_OBJ_FLAG_HIDDEN);
  if (conn && rangeUnusual) lv_obj_clear_flag(uiRangeWarn, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_add_flag(uiRangeWarn, LV_OBJ_FLAG_HIDDEN);
  lvgl_port_unlock();
}

// ---------------- Setup / loop ----------------
void setup() {
  Serial.begin(115200);
  Serial.println();
  printIdentity();
#if L400_MEASURE
  measureStart();
#endif

  Board *board = new Board();
  board->init();
  if (!board->begin()) Serial.println("!! display init failed");
  lvgl_port_init(board->getLCD(), board->getTouch());
  lvgl_port_lock(-1);
#if L400_MEASURE
  measureHook();
#endif
  buildUi();
#if L400_MEASURE
  mUiBuilt = true;
#endif
  lvgl_port_unlock();
#if L400_MEASURE
  measureStage("display");
#endif

  NimBLEDevice::init("L400-Remote");
  scanInit();
#if L400_MEASURE
  measureStage("ble");
#endif
}

void loop() {
  uint32_t now = millis();
  SerialCmds serialCmd = pollSerial(now);
  bool stop = reqStop.exchange(false) || serialCmd.stop;
  bool start = reqStart.exchange(false) || serialCmd.start;
  int steps = reqSteps.exchange(0) + serialCmd.steps;
#if L400_MEASURE
  measurePoll(now);
#endif

  if (!connected) {
    // STOP has nothing to talk to yet; a belt lost mid-run is stopped as soon as we reconnect.
    for (; steps > 0; steps--) adjustSpeed(+1);  // presets still work offline
    for (; steps < 0; steps++) adjustSpeed(-1);
    updateUi(now);
    if (searchStep(now) && lostWhileRunning) {
      Serial.println("Reconnected after losing link mid-run -> STOP");
      cmdStop();
      lostWhileRunning = false;
    }
    delay(5);
    return;
  }

  // Inputs: STOP first, always; it also cancels anything queued with it.
  if (stop) {
    cmdStop();
  } else if (start) {
    if (!running) cmdStart();
  } else {
    for (; steps > 0; steps--) adjustSpeed(+1);
    for (; steps < 0; steps++) adjustSpeed(-1);
  }

  // Adopt the treadmill's own target (e.g. changed from the app), but never while
  // our own change is in flight - a stale 0x05 must not undo the user's presses.
  if (devTargetNew) {
    devTargetNew = false;
    uint16_t t = devTarget;
    if (!speedDirty && !applyTargetOnRun && now - lastUserSpeedMs > 1500 &&
        now - lastSpeedSendMs > 1500 && t >= rangeMin && t <= rangeMax)
      targetRaw = t;
  }
  uint16_t sp = speedRaw;
  // Apply a preset chosen while stopped once the belt is moving after the countdown.
  if (running && applyTargetOnRun && sp >= rangeMin) {
    applyTargetOnRun = false;
    speedDirty = targetRaw != sp;
  }
  // Coalesce rapid +/- presses into at most one write every 250 ms.
  if (speedDirty && now - lastSpeedSendMs > 250) {
    speedDirty = false;
    lastSpeedSendMs = now;
    sendSpeed();
  }

  updateUi(now);
  delay(5);
}
