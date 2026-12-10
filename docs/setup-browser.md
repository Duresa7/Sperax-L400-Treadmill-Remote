# Use your computer as the remote

No account, nothing to install. You need a computer with Bluetooth and **Chrome or Edge**:

- **Windows 10/11:** works out of the box (the launcher opens Edge).
- **Mac:** Chrome or Edge. The launcher needs Python 3 (if it asks, run `xcode-select --install`).
- **Linux:** Chrome, if Bluetooth works on your computer.

Firefox and Safari don't support Web Bluetooth. Phones aren't supported yet.

## Steps

1. Turn the treadmill on with its power switch.
2. Close the **Sperax app** on your phone (or turn off the phone's Bluetooth). The treadmill only talks to one device at a time.
3. Download **[L400-Remote.zip](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/releases/latest/download/L400-Remote.zip)** and unzip it (right-click, *Extract All*).
4. Double-click **Start L400 Remote** (`.cmd` on Windows, `.command` on Mac/Linux). If Windows warns you, click *More info*, then *Run anyway*. On a Mac, right-click it and choose *Open*.
   A small black window opens (leave it open) and the browser shows the start page: choose **Use this browser**.
5. Click **Connect treadmill**. A window lists nearby devices: pick **SPERAX_L400_…** and click **Pair** (or Connect).
6. The top bar says **Connected**. With nobody on the belt, press **START**: after a 3-second countdown the belt runs at 0.6 mph. Press **STOP**.

That's it. Next time, double-click **Start L400 Remote** and click Connect. Close the black window when you're done.

## Using it

| | |
|---|---|
| **START** | Starts the belt (3-second countdown, then 0.6 mph). Keyboard: **S**. The first time per visit, it asks you to press S again to be sure. |
| **PAUSE / RESUME** | While the belt runs, START turns into **PAUSE**: the belt stops but the walk stays open. **RESUME** starts it again (with the countdown) and the time and distance carry on. If the treadmill can't pause, the remote stops the belt instead and still keeps the walk. **STOP** always ends the walk. |
| **STOP** | Stops immediately. Also: **Space** or **Esc** on the keyboard. |
| **+ / −** | Speed in 0.1 mph steps, 0.6 to 3.8 mph (the range the treadmill reports). Hold to change faster. Keyboard: **↑ / ↓**. |
| **Target** | Set it before pressing START and the belt goes to that speed once it starts moving. |
| **mph / km/h** | The switch at the top right of the speed panel picks how speeds and distances are shown. This computer remembers it. The treadmill still changes speed in its own steps (0.1 mph on the L400). |
| **Presets** | The three buttons under the target set it in one tap (1.5, 2.5 and 3.0 mph to start with). **Edit** changes them. They're saved in this browser. A preset outside the treadmill's range uses the nearest speed it offers. |
| **Walk timer** | *Stop after* N minutes (or miles), then **Set timer**. The belt stops when the time is up. For the last minute it slows to its lowest speed to cool down. 30 seconds before that, a yellow banner appears (with three beeps if your browser allows sound) offering **+5 min** or **Cancel timer**. |
| **Calories** | Off to start with. Open **Settings**, tick **Show calories (estimate)** and enter your weight once (lb or kg). It stays on this computer, and unticking the box deletes it. The speed panel then shows an estimate from your weight, speed and time, and each walk saved after that keeps it. It's a rough guide, not a measurement. |

The keys work wherever the focus is, even on another button. Space and Esc always STOP. The arrow keys change the speed, except while you're typing in a box (the timer, a preset). The STOP button reminds you: *Keyboard: Space = STOP*.

The page keeps your screen awake while connected.

**If Bluetooth drops while the belt is running**, the page turns red and says **LINK LOST**: use the treadmill's power switch if you need to stop right away. The page keeps reconnecting and sends STOP the moment it's back.

## Past walks

Each walk is saved when the belt stops. Open **Past walks** at the bottom of the page to see the date, time, distance and average speed of each one (and the calorie estimate, if you turned it on).

- **Download CSV** saves all your walks as a spreadsheet file.
- **Delete all** removes them from this computer.

Walks are stored only in this browser on this computer. Nothing is uploaded. Clearing the browser's site data deletes them, so download the CSV first if you want to keep them. Walks in the demo are shown but not saved.

## Try it without a treadmill

Press **Try demo**. A simulated treadmill behaves like the real one, including the countdown. The *Simulate* buttons at the top:

- **link loss** shows what happens when Bluetooth drops mid-walk.
- **km/h treadmill** shows what a non-L400 treadmill looks like, including the unusual-speed-range warning.
- **pause ignored** switches to a treadmill that doesn't pause, so you can see PAUSE stop the belt instead, and RESUME carry on the same walk.

## Troubleshooting

| Problem | Fix |
|---|---|
| "This browser can't use Bluetooth" | Use Chrome or Edge, and start it with the **Start L400 Remote** launcher (double-clicking the .html files doesn't work: browsers only allow Bluetooth on `localhost`). |
| The treadmill isn't in the list | Make sure it's switched on, and that the Sperax app (or another remote) isn't connected to it. Turn the treadmill off and on again. |
| "Could not connect" | Move closer, switch the treadmill off and on, try again. |
| Nothing happens on START | The status line shows "Treadmill refused START" with a code: please [report it](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/new?template=treadmill-report.yml) with that code. |
| Windows: no Bluetooth chooser appears | Check Bluetooth is on in Windows settings. |
| "Speed range looks unusual" | Your treadmill reports a speed range the L400 doesn't, so speeds are shown in km/h. Compare them with the treadmill's own display, and please [report your treadmill](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/new?template=treadmill-report.yml). |

## Prefer a terminal? (Python)

There's also a command-line remote for people comfortable with Python:

```powershell
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python tools\ftms_ctl.py
```

Type `start`, `+`, `-`, `speed 2.5`, or just press **Enter** to STOP. `quit` stops the belt and exits. On Mac/Linux use `.venv/bin/` instead of `.venv\Scripts\`.
