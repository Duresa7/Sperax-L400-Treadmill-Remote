// L400 walking pad BLE remote - Freenove FNK0047B (ESP32-WROVER)
//
// Talks standard FTMS (0x1826) to the treadmill, exactly like tools/ftms_ctl.py:
//   START = 07, STOP = 08 01, SET SPEED = 02 <u16 LE, 0.01 mph on the L400>
// Request Control (00) is sent once after connecting, exactly like the verified PC sequence:
// the L400 answers "failed" (04) but then obeys START. Without it, START is not acted on.
//
// Buttons (to GND, internal pull-ups):
//   START/STOP toggle  GPIO32      STOP (always stops)  GPIO33
//   SPEED +            GPIO27      SPEED -              GPIO26   (hold to repeat)
// Outputs: onboard LED GPIO2, LCD1602 I2C SDA13/SCL14.
// Unplug the camera module: it shares GPIO26/27.
//
// Serial (115200) also accepts: g=start  s=stop  +  -  (handy before wiring buttons)
// and the line "id", which prints the identity line "L400-REMOTE <version> freenove-wrover".
//
// Safety: if the link drops while the belt runs, the LCD shows LINK LOST, the remote
// reconnects and immediately sends STOP. Speed is clamped to the range the treadmill reports
// in Supported Speed Range (0x2AD4); the L400's 0.6-3.8 mph is the fallback if that read fails.

#include <Arduino.h>
#include <NimBLEDevice.h>
#include <atomic>

#ifndef USE_LCD
#define USE_LCD 1
#endif
#if USE_LCD
#include <LiquidCrystal_I2C.h>
#include <Wire.h>
#endif

// ---------------- Pins ----------------
static const int PIN_BTN_STARTSTOP = 32;
static const int PIN_BTN_STOP = 33;
static const int PIN_BTN_PLUS = 27;
static const int PIN_BTN_MINUS = 26;
static const int PIN_LED = 2;
static const int PIN_SDA = 13, PIN_SCL = 14;  // same as Freenove's LCD1602 tutorial

// ---------------- Treadmill ----------------
static const char *NAME_PREFIX = "SPERAX_L400";
static const NimBLEUUID UUID_FTMS((uint16_t)0x1826);
static const NimBLEUUID UUID_DATA((uint16_t)0x2ACD);
static const NimBLEUUID UUID_CP((uint16_t)0x2AD9);
static const NimBLEUUID UUID_STATUS((uint16_t)0x2ADA);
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
static volatile uint32_t lastDataMs = 0;
static volatile int lastCpResult = -1;
static volatile uint16_t devTarget = 0;    // from Machine Status 0x05
static volatile bool devTargetNew = false;
static volatile int refusedOp = -1, refusedCode = 0;  // last CP command the treadmill refused
static volatile uint32_t refusedAt = 0;

static uint16_t targetRaw = RAW_MIN;
static uint16_t clampSpeed(int raw) { return (uint16_t)constrain(raw, (int)rangeMin, (int)rangeMax); }
static bool speedDirty = false;      // target changed, needs sending
static bool applyTargetOnRun = false; // send preset once the belt is moving
static uint32_t lastSpeedSendMs = 0, lastUserSpeedMs = 0;

// ---------------- Buttons ----------------
struct Button {
  int pin;
  bool repeat;
  bool stable = false, raw = false;
  uint32_t changedAt = 0, pressedAt = 0, lastRepeat = 0;
  Button(int p, bool r) : pin(p), repeat(r) {}
  // true on press, and periodically while held if repeat is enabled
  bool update(uint32_t now) {
    bool r = digitalRead(pin) == LOW;
    if (r != raw) { raw = r; changedAt = now; }
    if (now - changedAt > 25 && r != stable) {
      stable = r;
      if (stable) { pressedAt = lastRepeat = now; return true; }
    }
    if (repeat && stable && now - pressedAt > 500 && now - lastRepeat > 150) {
      lastRepeat = now;
      return true;
    }
    return false;
  }
};
static Button btnStartStop(PIN_BTN_STARTSTOP, false), btnStop(PIN_BTN_STOP, false),
    btnPlus(PIN_BTN_PLUS, true), btnMinus(PIN_BTN_MINUS, true);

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
    lastCpResult = d[2];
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
  lastDataMs = millis();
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

// ---------------- Scan (in the background) ----------------
// NimBLE scans in its own task, in 1.5 s windows that loop() restarts. The callback only notes
// the first SPERAX_L400_ advertiser; loop() then stops the scan and connects. Nothing here
// blocks loop(), so the LED, LCD and serial port keep working while it searches.
static const uint32_t SCAN_WINDOW_MS = 1500, CONNECT_RETRY_MS = 500;
static std::atomic<bool> scanHit{false};  // set once scanAddr/scanName hold a treadmill
static NimBLEAddress scanAddr;
static char scanName[32];
static uint32_t nextScanMs = 0;

class ScanCB : public NimBLEScanCallbacks {
  void onResult(const NimBLEAdvertisedDevice *d) override {
    if (scanHit.load(std::memory_order_acquire)) return;  // loop() hasn't taken the last one yet
    std::string name = d->getName();
    if (name.rfind(NAME_PREFIX, 0) != 0) return;
    scanAddr = d->getAddress();
    size_t i = 0;
    for (; i < name.size() && i < sizeof scanName - 1; i++) scanName[i] = isprint((uint8_t)name[i]) ? name[i] : '?';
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
  if (auto *c = svc->getCharacteristic(NimBLEUUID((uint16_t)0x2AD3))) {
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
    if (connectTreadmill(addr)) return true;
    nextScanMs = millis() + CONNECT_RETRY_MS;
    return false;
  }
  if (!scan->isScanning() && (int32_t)(now - nextScanMs) >= 0 && !scan->start(SCAN_WINDOW_MS, false, true))
    nextScanMs = now + 100;  // the BLE stack isn't ready yet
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
// Everything waiting on the serial port is read every loop, also while searching.
// One-letter commands: g=start  s=stop  +  -   (acted on only while connected)
// The line "id" prints the identity line, which is also printed at boot:
//   L400-REMOTE <version> <board>      e.g. "L400-REMOTE 0.2.0 freenove-wrover"
// Tools that look for this firmware on a serial port match "L400-REMOTE " at the start of a line.
#ifndef L400_VERSION
#define L400_VERSION "dev"  // firmware/version.py sets the real one
#endif
static const char *BOARD_ID = "freenove-wrover";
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
static SerialCmds pollSerial() {
  SerialCmds cmd;
  for (int budget = 256; budget > 0 && Serial.available() > 0; budget--) textByte((uint8_t)Serial.read(), cmd);
  return cmd;
}

// ---------------- LCD ----------------
#if USE_LCD
static LiquidCrystal_I2C *lcd = nullptr;
static void lcdInit() {
  Wire.begin(PIN_SDA, PIN_SCL);
  for (uint8_t addr : {0x27, 0x3F}) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission() == 0) {
      lcd = new LiquidCrystal_I2C(addr, 16, 2);
      lcd->init();
      lcd->backlight();
      Serial.printf("LCD at 0x%02X\n", addr);
      return;
    }
  }
  Serial.println("No LCD found (that's fine)");
}
static void lcdLine(int row, const char *s) {
  char buf[17];
  snprintf(buf, sizeof buf, "%-16s", s);
  lcd->setCursor(0, row);
  lcd->print(buf);
}
#endif

static void render(uint32_t now) {
  static uint32_t last = 0;
  if (now - last < 250) return;
  last = now;
  char l1[24], l2[24];
  uint16_t sp = speedRaw;
  const char *unit = unitKmh ? "kmh" : "mph";
  if (!connected) {
    snprintf(l1, sizeof l1, lostWhileRunning ? "!! LINK LOST !!" : "Searching L400..");
    if (lostWhileRunning) snprintf(l2, sizeof l2, "Use power switch");
    else snprintf(l2, sizeof l2, "set %d.%d %s", targetRaw / 100, (targetRaw % 100) / 10, unit);
  } else {
    if (running)
      snprintf(l1, sizeof l1, unitKmh ? "RUN %d.%d>%d.%d %s" : "RUN %d.%d >%d.%d %s", sp / 100, (sp % 100) / 10,
               targetRaw / 100, (targetRaw % 100) / 10, unit);
    else
      snprintf(l1, sizeof l1, "READY set %d.%d", targetRaw / 100, (targetRaw % 100) / 10);
    // Distance in the speed unit: hundredths of a mile or of a km.
    uint32_t hundredths = unitKmh ? (uint32_t)(distanceM / 10UL) : (uint32_t)(distanceM * 100UL / 1609UL);
    // An unusual range alternates line 2 with a warning: check the speeds on the treadmill's display.
    if (rangeUnusual && (now / 3000) % 2)
      snprintf(l2, sizeof l2, "Odd range: km/h?");
    else
      snprintf(l2, sizeof l2, "%2d:%02d  %lu.%02lu %s", elapsedS / 60, elapsedS % 60,
               (unsigned long)(hundredths / 100), (unsigned long)(hundredths % 100), unitKmh ? "km" : "mi");
  }
#if USE_LCD
  if (lcd) { lcdLine(0, l1); lcdLine(1, l2); }
#endif
  static uint32_t lastLog = 0;
  if (connected && running && now - lastLog > 2000) {
    lastLog = now;
    Serial.printf("[%s | %s]\n", l1, l2);
  }
}

// ---------------- Setup / loop ----------------
void setup() {
  Serial.begin(115200);
  Serial.println();  // end whatever the boot ROM printed
  printIdentity();
  for (int p : {PIN_BTN_STARTSTOP, PIN_BTN_STOP, PIN_BTN_PLUS, PIN_BTN_MINUS}) pinMode(p, INPUT_PULLUP);
  pinMode(PIN_LED, OUTPUT);
#if USE_LCD
  lcdInit();
#endif
  NimBLEDevice::init("L400-Remote");
  scanInit();
}

void loop() {
  uint32_t now = millis();
  // Read the port even while searching. Commands typed then are dropped, not saved up for later:
  // a queued 'g' must not start the belt the moment the treadmill connects.
  SerialCmds serialCmd = pollSerial();

  if (!connected) {
    digitalWrite(PIN_LED, (now / 150) % 2);  // fast blink = searching
    render(now);
    if (searchStep(now) && lostWhileRunning) {
      Serial.println("Reconnected after losing link mid-run -> STOP");
      cmdStop();
      lostWhileRunning = false;
    }
    return;
  }

  digitalWrite(PIN_LED, running ? (now / 600) % 2 : HIGH);  // solid = ready, slow blink = running

  // Inputs: dedicated STOP first, always.
  bool stopPressed = btnStop.update(now) || serialCmd.stop;
  bool togglePressed = btnStartStop.update(now);
  bool plus = btnPlus.update(now);
  bool minus = btnMinus.update(now);

  if (stopPressed) {
    cmdStop();
  } else if (togglePressed) {
    if (running) cmdStop(); else cmdStart();
  } else if (serialCmd.start) {
    cmdStart();
  } else {
    if (plus) adjustSpeed(+1);
    if (minus) adjustSpeed(-1);
    for (; serialCmd.steps > 0; serialCmd.steps--) adjustSpeed(+1);
    for (; serialCmd.steps < 0; serialCmd.steps++) adjustSpeed(-1);
  }

  // Adopt the treadmill's own target (e.g. changed from the app), but never while
  // our own change is in flight - a stale 0x05 must not undo the user's presses.
  // (Syncing from live belt speed would grab mid-ramp values, so we don't.)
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

  render(now);
}
