# Untamed Web

An open-source Web Bluetooth app for Cowboy e-bikes, written from scratch using the register documentation in this repository ([IOS.md](../IOS.md)). It runs in the browser, so it works on Android, desktop, and iPhone (via the Bluefy browser), and you can install it to your home screen like an app.

> Removing the speed limit makes the bike illegal on public roads in most of Europe and voids the Cowboy warranty. Use at your own risk.

## Features
- Connects over the Nordic UART service and **reads the current settings** back from the bike.
- Speed limit on/off, field weakening (0–25 %), hall interpolation transitions.
- Every change is **read back and verified**. If new firmware overrides a value, the app tells you.
- Saves your bike's original values and restores them; save to flash (with confirmation).
- There is no universal stock value: a Cowboy Classic (C4) on the latest firmware in December 2026 read about 18.3 % field weakening and 40–50 hall transitions, and juddered at 1.
- Auto unlock (C1+) and PCB restart.
- **Expert mode**: read or write any register, or send a raw hex frame. Useful for working out what newer firmware changed.
- A log of every byte sent and received.

## Firmware notes
- C1+–C3 and C4 up to v4.20: the documented settings work.
- **v4.21+ (Adaptive Power 2.0):** reports say field weakening causes power loss after a full stop. Leave field weakening at the value your bike came with. Other tools cap speed on v4.22+ rather than removing the limit; the register for that isn't publicly documented yet. Use expert mode to look for it.

## Android app (APK)
The same app is also available as an APK; see [../android/README.md](../android/README.md).

## Use it
Web Bluetooth only works over **https** (or `localhost`).

**Host it with GitHub Pages:** in the repo's *Settings → Pages*, choose *Deploy from a branch*, select the branch and the `/ (root)` folder. The app is then at `https://<user>.github.io/<repo>/app/`.

**Install on Android:** open the URL in Chrome → ⋮ → *Install app* / *Add to Home screen*.
**iPhone:** open the URL in **Bluefy** (Safari and Chrome on iOS have no Bluetooth).

Then: unlock the bike with the Cowboy app, **fully close the Cowboy app**, and tap Connect.

## Develop
No build step. Serve the folder locally, for example `python3 -m http.server` in `app/`, and open `http://localhost:8000`.
Tests for the Modbus framing: `node --test app/test/modbus.test.mjs`.
