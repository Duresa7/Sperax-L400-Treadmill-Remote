# Use your browser as the remote

No downloads, no accounts. Works on:

- **Windows or Mac laptop:** Chrome or Edge
- **Android phone:** Chrome
- **iPhone or iPad:** Safari can't do Bluetooth. Install the free **Bluefy** browser app and open the page there.
- Linux: Chrome, if Bluetooth works on your computer.

Firefox and Safari don't support Web Bluetooth.

## Steps

1. Turn the treadmill on with its power switch.
2. Close the **Sperax app** on your phone (or turn off the phone's Bluetooth). The treadmill only talks to one device at a time.
3. Open **[duresa7.github.io/Sperax-L400-Treadmill-Remote/remote.html](https://duresa7.github.io/Sperax-L400-Treadmill-Remote/remote.html)**.
4. Click **Connect treadmill**. A window lists nearby devices: pick **SPERAX_L400_…** and click **Pair** (or Connect).
5. The top bar says **Connected**. With nobody on the belt, press **START**: after a 3-second countdown the belt runs at 0.6 mph. Press **STOP**.

That's it. Next time, just open the page and click Connect.

## Using it

| | |
|---|---|
| **START** | Starts the belt (3-second countdown, then 0.6 mph). |
| **STOP** | Stops immediately. Also: **Space** or **Esc** on the keyboard. |
| **+ / −** | Speed in 0.1 mph steps, 0.6 to 3.8 mph. Hold to change faster. Keyboard: **↑ / ↓**. |
| **Target** | Set it before pressing START and the belt goes to that speed once it starts moving. |

The page keeps your screen awake while connected.

**If Bluetooth drops while the belt is running**, the page turns red and says **LINK LOST**: use the treadmill's power switch if you need to stop right away. The page keeps reconnecting and sends STOP the moment it's back.

## Try it without a treadmill

Press **Try demo** (or open [remote.html?demo](https://duresa7.github.io/Sperax-L400-Treadmill-Remote/remote.html?demo)). A simulated treadmill behaves like the real one, including the countdown. **Simulate link loss** shows what happens when Bluetooth drops mid-walk.

## Troubleshooting

| Problem | Fix |
|---|---|
| "This browser can't use Bluetooth" | Use Chrome or Edge (or Bluefy on iPhone). |
| The treadmill isn't in the list | Make sure it's switched on, and that the Sperax app (or another remote) isn't connected to it. Turn the treadmill off and on again. |
| "Could not connect" | Move closer, switch the treadmill off and on, try again. |
| Nothing happens on START | The status line shows "Treadmill refused START" with a code: please [open an issue](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues) with it. |
| Windows: no Bluetooth chooser appears | Check Bluetooth is on in Windows settings. |

## Prefer a terminal? (Python)

There's also a command-line remote for people comfortable with Python:

```powershell
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python tools\ftms_ctl.py
```

Type `start`, `+`, `-`, `speed 2.5`, or just press **Enter** to STOP. `quit` stops the belt and exits. On Mac/Linux use `.venv/bin/` instead of `.venv\Scripts\`.
