# ScreenGuard

**Asks before any app captures your screen, shows which app it was, and keeps a history.**

On GNOME, every screenshot an app takes goes through the shell's own screenshot service. ScreenGuard sits in front of it, so a capture waits for your answer before any pixels are read:

```
Some App wants to capture the whole screen
[ Always Deny ]  [ Deny ]  [ Allow Once ]  [ Always Allow ]
```

- **Finds the real app.** The shell only sees the desktop portal calling it, so ScreenGuard watches the portal requests (with `dbus-monitor`) to name the process that actually asked.
- **Remembers answers.** "Always" answers are kept per app and can be forgotten from the menu or settings.
- **Doesn't get in your way.** Print Screen and GNOME's own screenshot tool, colour pickers and area selections are allowed and only logged.
- **Reports screencasts and remote desktop.** These run inside Mutter and can't be blocked by an extension, so they are logged and shown instead.
- **No answer means no.** If you don't answer within 25 seconds the capture is denied and logged as *missed*.

## gnome-shell memory

Repeated screen captures can make gnome-shell's memory grow. ScreenGuard shows the shell's memory in the top bar once it passes 2 GB, samples it over time, and raises an alert if it climbs quickly. During a fast climb it writes down what the desktop was doing (focused and fullscreen windows, recent window and notification events, lock and idle state) so the cause can be found later.

## Activity viewer

The settings window (`gnome-extensions prefs screenguard@manor7777.github.io`, or **Open activity viewer** in the menu) shows:

- the history of capture requests, filterable to blocked and missed ones, and grouped by app;
- remembered answers, with **Forget**;
- a gnome-shell memory chart for the last few hours;
- buttons to reset the history and open the raw log files.

## Where data is kept

Everything stays on your computer:

| Path | Contents |
|---|---|
| `~/.config/screenguard/permissions.json` | Your "Always" answers |
| `~/.local/state/screenguard/log.jsonl` | Capture history |
| `~/.local/state/screenguard/memory.jsonl` | gnome-shell memory samples |
| `~/.local/state/screenguard/alarms.jsonl` and alarm folders | Memory-spike reports, **including a few screenshots taken during the spike** |

Delete the folders (or use **Reset history**) to clear them.

## Requirements

- GNOME Shell 50
- `dbus-monitor` (package `dbus-bin` on Debian / Ubuntu, usually installed)

## Install

```bash
git clone https://github.com/manor7777/screenguard
cd screenguard
make install
gnome-extensions enable screenguard@manor7777.github.io
```

Log out and back in once: on Wayland, GNOME only discovers new extensions at login. For development, `make link` symlinks the checkout into your extensions folder instead.

## Limitations

- Works by wrapping gnome-shell internals, so a new GNOME release can need an update.
- Screencasts and remote-desktop sessions can only be reported, not blocked.
- Apps with direct access to the display (X11 apps on Xorg, or anything running as root) do not go through the shell and are not seen.

## License

[MIT](LICENSE)
