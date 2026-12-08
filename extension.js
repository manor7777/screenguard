// ScreenGuard: asks before any app captures the screen, and shows which app it was.
//
// Every screenshot an app takes on GNOME ends up as a call to gnome-shell's own screenshot service
// (org.gnome.Shell.Screenshot), which only the desktop portal and the Print Screen key handler may call.
// We wrap that service's methods, so a capture waits for an answer before any pixels are read.
//
// The shell only sees the portal as the caller, so a `dbus-monitor` child process watches the portal
// requests themselves (and screencast / remote-desktop sessions, which run in Mutter's C code and can
// only be reported, not blocked) to find the process that really asked.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

Gio._promisify(Gio.DBusConnection.prototype, 'call');
Gio._promisify(Shell.Screenshot.prototype, 'screenshot');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

// The screenshot service methods that read pixels for an app, and what to call them.
const GATED = {
    ScreenshotAsync: 'the whole screen',
    ScreenshotAreaAsync: 'part of the screen',
    ScreenshotWindowAsync: 'a window',
};
// Methods that are driven by the user (a picker or the screenshot UI): logged, never asked about.
const LOGGED = {
    PickColorAsync: 'a colour pick',
    InteractiveScreenshotAsync: 'the screenshot tool',
    SelectAreaAsync: 'an area selection',
};

// How long a portal request may wait for its matching shell call, and the dialog for an answer.
const MATCH_MS = 3000;
const ANSWER_SECONDS = 25;
// Above this much private memory in gnome-shell, the panel shows it.
const WARN_MB = 2048;
const LOG_KEEP = 200;

const MONITOR_RULES = [
    "type='method_call',interface='org.freedesktop.portal.Screenshot'",
    "type='method_call',interface='org.freedesktop.portal.ScreenCast'",
    "type='method_call',interface='org.freedesktop.portal.RemoteDesktop'",
    "type='method_call',interface='org.gnome.Mutter.ScreenCast'",
    "type='method_call',interface='org.gnome.Mutter.RemoteDesktop'",
    "type='method_call',interface='org.gnome.Mutter.ScreenCast.Session'",
];

const decoder = new TextDecoder();

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : null;
    } catch {
        return null;
    }
}

function shellPrivateMB() {
    const text = readText('/proc/self/smaps_rollup') ?? '';
    const m = text.match(/^Private_Dirty:\s+(\d+)/m);
    return m ? Math.round(Number(m[1]) / 1024) : 0;
}

function parentPid(pid) {
    const m = (readText(`/proc/${pid}/status`) ?? '').match(/^PPid:\s+(\d+)/m);
    return m ? Number(m[1]) : 0;
}

// Who a process is: a stable key for remembering the answer, and a name to show.
function describePid(pid) {
    const info = {pid, key: null, name: null, exe: null, cmdline: '', via: ''};
    if (!pid)
        return {...info, key: 'unknown', name: 'An unknown app'};

    try {
        info.exe = GLib.file_read_link(`/proc/${pid}/exe`);
    } catch {}
    info.cmdline = (readText(`/proc/${pid}/cmdline`) ?? '').split('\0').filter(Boolean).join(' ').slice(0, 300);
    const comm = (readText(`/proc/${pid}/comm`) ?? '').trim();
    const cgroup = readText(`/proc/${pid}/cgroup`) ?? '';

    let m;
    const appSys = Shell.AppSystem.get_default();
    if ((m = cgroup.match(/app-flatpak-(.+?)-\d+\.scope/))) {
        info.key = `flatpak:${m[1]}`;
        info.name = appSys.lookup_app(`${m[1]}.desktop`)?.get_name() ?? m[1];
        info.via = 'Flatpak';
    } else if ((m = cgroup.match(/snap\.([^.]+)\.[^/]*\.scope/))) {
        info.key = `snap:${m[1]}`;
        info.name = m[1];
        info.via = 'Snap';
    } else if ((m = cgroup.match(/app-gnome-(.+?)-\d+\.scope/))) {
        const id = m[1].replace(/\\x2d/g, '-');
        const app = appSys.lookup_app(`${id}.desktop`);
        if (app) {
            info.key = `desktop:${id}`;
            info.name = app.get_name();
            info.via = 'launched from the desktop';
        }
    }

    // Otherwise, the first ancestor with a window the shell knows about.
    if (!info.key) {
        const tracker = Shell.WindowTracker.get_default();
        for (let p = pid, i = 0; p > 1 && i < 12; p = parentPid(p), i++) {
            const app = tracker.get_app_from_pid(p);
            if (app) {
                info.key = `desktop:${app.get_id()}`;
                info.name = app.get_name();
                info.via = p === pid ? 'its window' : `parent process ${p}`;
                break;
            }
        }
    }
    if (!info.key) {
        info.key = info.exe ? `exe:${info.exe}` : `comm:${comm}`;
        info.name = comm || GLib.path_get_basename(info.exe ?? '') || `process ${pid}`;
    }
    return info;
}

function dbusPid(sender) {
    return new Promise(resolve => {
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetConnectionUnixProcessID', new GLib.Variant('(s)', [sender]), new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, 2000, null, (conn, res) => {
                try {
                    resolve(conn.call_finish(res).deepUnpack()[0]);
                } catch {
                    resolve(0);
                }
            });
    });
}

function nameOwner(name) {
    return new Promise(resolve => {
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetNameOwner', new GLib.Variant('(s)', [name]), new GLib.VariantType('(s)'),
            Gio.DBusCallFlags.NONE, 2000, null, (conn, res) => {
                try {
                    resolve(conn.call_finish(res).deepUnpack()[0]);
                } catch {
                    resolve(null);
                }
            });
    });
}

// ---------------------------------------------------------------------------------------------------
// Watching the portal: a dbus-monitor child, read line by line on the main loop.
// ---------------------------------------------------------------------------------------------------

class PortalWatcher {
    constructor(onRequest) {
        this._onRequest = onRequest;
        this._current = null;
        this._retry = 0;
        this._start();
    }

    _start() {
        this._cancel = new Gio.Cancellable();
        try {
            this._proc = Gio.Subprocess.new(['dbus-monitor', '--session', ...MONITOR_RULES],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            console.error(`ScreenGuard: could not start dbus-monitor: ${e.message}`);
            return;
        }
        this._stream = new Gio.DataInputStream({base_stream: this._proc.get_stdout_pipe()});
        this._read();
    }

    _read() {
        this._stream.read_line_async(GLib.PRIORITY_DEFAULT, this._cancel, (stream, res) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch {
                return;
            }
            if (line === null) {
                this._flush();
                this._restartLater();
                return;
            }
            this._line(line);
            this._read();
        });
    }

    _restartLater() {
        if (this._destroyed || this._retry)
            return;
        this._retry = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            this._retry = 0;
            this._start();
            return GLib.SOURCE_REMOVE;
        });
    }

    // A header line starts a message; the lines under it are its arguments.
    _line(line) {
        if (/^(method call|signal|method return|error) /.test(line)) {
            this._flush();
            const m = line.match(/^method call .*sender=(\S+) .*interface=([^;]+); member=(\S+)/);
            this._current = m ? {sender: m[1], iface: m[2], member: m[3], body: []} : null;
        } else if (this._current && this._current.body.length < 200) {
            this._current.body.push(line.trim());
        }
        // A message is complete when the next one starts, or when nothing more arrives for a moment.
        if (this._flushId)
            GLib.source_remove(this._flushId);
        this._flushId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            this._flushId = 0;
            this._flush();
            return GLib.SOURCE_REMOVE;
        });
    }

    _flush() {
        const msg = this._current;
        this._current = null;
        if (!msg)
            return;
        // `interactive: true` means the portal shows its own dialog, so the user already chose.
        const i = msg.body.findIndex(l => l === 'string "interactive"');
        msg.interactive = i >= 0 && msg.body.slice(i, i + 4).some(l => /boolean true/.test(l));
        delete msg.body;
        this._onRequest(msg);
    }

    destroy() {
        this._destroyed = true;
        if (this._retry)
            GLib.source_remove(this._retry);
        if (this._flushId)
            GLib.source_remove(this._flushId);
        this._cancel?.cancel();
        this._proc?.force_exit();
    }
}

// ---------------------------------------------------------------------------------------------------
// The question
// ---------------------------------------------------------------------------------------------------

function ask(who, what) {
    return new Promise(resolve => {
        const dialog = new ModalDialog.ModalDialog({styleClass: 'screenguard-dialog', destroyOnClose: true});
        const content = new Dialog.MessageDialogContent({
            title: `${who.name} wants to capture ${what}`,
            description: 'An app asked GNOME for a screenshot. Nothing has been captured yet.',
        });
        dialog.contentLayout.add_child(content);

        const lines = [`Process ${who.pid}${who.via ? ` (${who.via})` : ''}`];
        if (who.exe)
            lines.push(who.exe);
        if (who.cmdline && who.cmdline !== who.exe)
            lines.push(who.cmdline);
        const details = new St.Label({text: lines.join('\n'), style_class: 'screenguard-details'});
        details.clutter_text.line_wrap = true;
        dialog.contentLayout.add_child(details);

        let done = false;
        let destroyed = false;
        let timer = 0;
        const finish = answer => {
            if (done)
                return;
            done = true;
            if (timer)
                GLib.source_remove(timer);
            if (!destroyed)
                dialog.close();
            resolve(answer);
        };
        dialog.setButtons([
            {label: 'Always Deny', action: () => finish('always-deny')},
            {label: 'Deny', action: () => finish('deny'), key: Clutter.KEY_Escape},
            {label: 'Allow Once', action: () => finish('allow')},
            {label: 'Always Allow', action: () => finish('always-allow'), default: true},
        ]);
        dialog.connect('destroy', () => {
            destroyed = true;
            finish('deny');
        });
        timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, ANSWER_SECONDS, () => {
            timer = 0;
            finish('missed');
            return GLib.SOURCE_REMOVE;
        });
        if (!dialog.open())
            finish('missed');
    });
}

// ---------------------------------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------------------------------

const Indicator = GObject.registerClass(
class ScreenGuardIndicator extends PanelMenu.Button {
    _init(guard) {
        super._init(0.5, 'ScreenGuard', false);
        this._guard = guard;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        box.add_child(new St.Icon({icon_name: 'camera-web-symbolic', style_class: 'system-status-icon'}));
        this._missedLabel = new St.Label({style_class: 'screenguard-label screenguard-alert', y_align: Clutter.ActorAlign.CENTER, visible: false});
        box.add_child(this._missedLabel);
        this._label =new St.Label({style_class: 'screenguard-label', y_align: Clutter.ActorAlign.CENTER, visible: false});
        box.add_child(this._label);
        this.add_child(box);

        this._memItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this.menu.addMenuItem(this._memItem);
        this._countItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this.menu.addMenuItem(this._countItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Recent'));
        this._logSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._logSection);

        this._permsMenu = new PopupMenu.PopupSubMenuMenuItem('Remembered answers');
        this.menu.addMenuItem(this._permsMenu);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const viewer = new PopupMenu.PopupMenuItem('Open activity viewer');
        viewer.connect('activate', () => guard.openViewer());
        this.menu.addMenuItem(viewer);
        const reset = new PopupMenu.PopupMenuItem('Reset history (start fresh from now)');
        reset.connect('activate', () => guard.resetHistory());
        this.menu.addMenuItem(reset);
        const open = new PopupMenu.PopupMenuItem('Open raw log file');
        open.connect('activate', () => {
            try {
                const file = Gio.File.new_for_path(guard.logPath);
                if (!file.query_exists(null)) {
                    if (!file.get_parent().query_exists(null))
                        file.get_parent().make_directory_with_parents(null);
                    file.create(Gio.FileCreateFlags.NONE, null).close(null);
                }
                Gio.AppInfo.launch_default_for_uri(file.get_uri(),
                    global.create_app_launch_context(0, -1));
            } catch (e) {
                Main.notify('ScreenGuard', `Could not open the log: ${e.message}`);
            }
        });
        this.menu.addMenuItem(open);

        this.menu.connect('open-state-changed', (_m, isOpen) => {
            if (isOpen)
                this.refresh();
        });
        this.refresh();
    }

    refresh() {
        const g = this._guard;
        const mb = shellPrivateMB();
        const gb = (mb / 1024).toFixed(1);
        this._memItem.label.text = `gnome-shell memory: ${mb >= 1024 ? `${gb} GB` : `${mb} MB`}`;
        this._label.visible = mb >= WARN_MB;
        this._label.text = `${gb} GB`;
        this._label.style_class = `screenguard-label ${mb >= WARN_MB * 4 ? 'screenguard-alert' : 'screenguard-warn'}`;
        this._countItem.label.text =
            `Since login: ${g.counts.allowed} allowed, ${g.counts.denied} denied, ${g.counts.missed} missed, ${g.counts.casts} screencasts`;
        this._missedLabel.visible = g.missed > 0;
        this._missedLabel.text = `${g.missed} missed`;

        if (!this.menu.isOpen)
            return;
        this._logSection.removeAll();
        const recent = g.recent.slice(-10).reverse();
        if (!recent.length)
            this._logSection.addMenuItem(new PopupMenu.PopupMenuItem('Nothing yet', {reactive: false}));
        for (const e of recent) {
            const t = GLib.DateTime.new_from_unix_local(e.time).format('%H:%M:%S');
            const item = new PopupMenu.PopupMenuItem(`${t}  ${e.name}: ${e.what} (${e.result})`, {reactive: false});
            item.label.add_style_class_name('screenguard-log-item');
            this._logSection.addMenuItem(item);
        }

        this._permsMenu.menu.removeAll();
        const entries = Object.entries(g.perms);
        if (!entries.length)
            this._permsMenu.menu.addMenuItem(new PopupMenu.PopupMenuItem('None', {reactive: false}));
        for (const [key, p] of entries) {
            const item = new PopupMenu.PopupMenuItem(`${p.allow ? 'Allowed' : 'Denied'}: ${p.name} (click to forget)`);
            item.connect('activate', () => g.forget(key));
            this._permsMenu.menu.addMenuItem(item);
        }
    }

    flash() {
        this.add_style_class_name('screenguard-active');
        if (this._flashId)
            GLib.source_remove(this._flashId);
        this._flashId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._flashId = 0;
            this.remove_style_class_name('screenguard-active');
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._flashId)
            GLib.source_remove(this._flashId);
        super.destroy();
    }
});

// ---------------------------------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------------------------------

// How long after a capture to read the shell's memory again, to see what it kept.
// ----- Fast-growth alarm -----
//
// A leak that comes in bursts (hundreds of MB in a few minutes) is caught while it happens, and
// what the desktop was doing then is written to alarms.jsonl: the focused and fullscreen windows,
// the window list, DimmerBut's tint, whether the screen was locked or idle, and the events of the
// minutes before (windows opening, focus and fullscreen changes, notifications, tint changes).

const POLL_SECONDS = 5;
const RATE_WINDOW_SECONDS = 60;
// Growth inside RATE_WINDOW_SECONDS that starts a spike.
const ALARM_MB = Number(GLib.getenv('SCREENGUARD_TEST_ALARM_MB') ?? 150);
// A spike ends once growth over RATE_WINDOW_SECONDS stays below this.
const QUIET_MB = Math.min(20, ALARM_MB / 2);
const EVENT_KEEP_SECONDS = 180;
// While a spike lasts: a screenshot at the start, one a minute (up to this many), and one at the end.
// Each screenshot itself leaves ~10-25 MB in gnome-shell (the same leak), so keep them few; that growth
// is subtracted before deciding whether memory is still climbing.
const SHOTS_DURING = 2;
// Spike folders (screenshots, log, suspects) kept; older ones are deleted.
const SPIKES_KEEP = 30;
const DIMMER = ['io.github.manor7777.DimmerBut', '/io/github/manor7777/DimmerBut', 'io.github.manor7777.DimmerBut1'];

// Cheap enough to read every few seconds: resident minus shared pages.
function shellResidentMB() {
    const f = (readText('/proc/self/statm') ?? '').split(' ').map(Number);
    return f.length > 2 ? Math.round(((f[1] - f[2]) * 4096) / 1048576) : 0;
}

function describeWindow(w) {
    if (!w)
        return null;
    const app = Shell.WindowTracker.get_default().get_window_app(w);
    const rect = w.get_frame_rect();
    return {
        app: app?.get_name() ?? w.get_wm_class() ?? '?',
        title: (w.get_title() ?? '').slice(0, 80),
        x11: w.get_client_type() === Meta.WindowClientType.X11,
        pid: w.get_pid(),
        fullscreen: w.is_fullscreen(),
        minimized: w.minimized,
        size: `${rect.width}x${rect.height}`,
    };
}

const label = w => {
    const d = describeWindow(w);
    return d ? `${d.app}${d.x11 ? ' (X11)' : ''}: ${d.title}` : 'nothing';
};

// ----- Process suspects -----

const CLK_TCK = 100;
const myUid = GLib.getenv('UID') ? Number(GLib.getenv('UID')) : new Gio.Credentials().get_unix_user();

// Every process of this user: pid, name, command line, CPU ticks so far, start time (seconds since boot).
function listProcesses() {
    const out = new Map();
    const dir = Gio.File.new_for_path('/proc');
    let en;
    try {
        en = dir.enumerate_children('standard::name,unix::uid', Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return out;
    }
    let info;
    while ((info = en.next_file(null))) {
        const name = info.get_name();
        if (!/^\d+$/.test(name) || info.get_attribute_uint32('unix::uid') !== myUid)
            continue;
        const stat = readText(`/proc/${name}/stat`);
        if (!stat)
            continue;
        const close = stat.lastIndexOf(')');
        const f = stat.slice(close + 2).split(' ');
        out.set(Number(name), {
            pid: Number(name),
            comm: stat.slice(stat.indexOf('(') + 1, close),
            ticks: Number(f[11]) + Number(f[12]),
            startedAt: Number(f[19]) / CLK_TCK,
            rssMB: Math.round(Number(f[21]) * 4096 / 1048576),
        });
    }
    en.close(null);
    return out;
}

function uptime() {
    return Number((readText('/proc/uptime') ?? '0').split(' ')[0]);
}

function cmdline(pid) {
    return (readText(`/proc/${pid}/cmdline`) ?? '').split('\0').join(' ').trim().slice(0, 200);
}

// Rank the processes most likely behind a spike. Each gets a score and the reasons for it.
function rankSuspects(before, after, seconds, events) {
    const up = uptime();
    const byPid = new Map();
    const add = (pid, points, reason) => {
        const p = after.get(pid) ?? before.get(pid);
        if (!p || p.comm === 'gnome-shell')
            return;
        const s = byPid.get(pid) ?? {pid, name: p.comm, cmdline: cmdline(pid), rssMB: p.rssMB, score: 0, reasons: []};
        s.score += points;
        s.reasons.push(reason);
        byPid.set(pid, s);
    };

    for (const w of global.display.list_all_windows()) {
        const pid = w.get_pid();
        if (pid <= 0)
            continue;
        const app = Shell.WindowTracker.get_default().get_window_app(w)?.get_name() ?? w.get_wm_class();
        const x11 = w.get_client_type() === Meta.WindowClientType.X11 ? ' (X11)' : '';
        if (w.is_fullscreen())
            add(pid, 4, `fullscreen window${x11}: ${app}`);
        if (w === global.display.focus_window)
            add(pid, 2, `focused window${x11}: ${app}`);
    }
    // CPU used between the two process lists.
    const cpu = [];
    for (const [pid, p] of after) {
        const b = before.get(pid);
        if (b && seconds > 0)
            cpu.push([pid, ((p.ticks - b.ticks) / CLK_TCK / seconds) * 100]);
    }
    cpu.sort((a, b) => b[1] - a[1]);
    for (const [pid, pct] of cpu.slice(0, 5)) {
        if (pct >= 5)
            add(pid, Math.min(3, pct / 30), `using ${Math.round(pct)}% CPU`);
    }
    // Started in the last 5 minutes.
    for (const [pid, p] of after) {
        const age = up - p.startedAt;
        if (age >= 0 && age < 300)
            add(pid, 2, `started ${Math.round(age)} s ago`);
    }
    // Windows that opened or got focus just before.
    for (const e of events) {
        const m = e.what.match(/^(?:opened|focus|fullscreen:) (.+?)(?: \(X11\))?:/);
        if (!m)
            continue;
        for (const w of global.display.list_all_windows()) {
            const app = Shell.WindowTracker.get_default().get_window_app(w)?.get_name() ?? w.get_wm_class();
            if (app === m[1])
                add(w.get_pid(), 0.5, `"${e.what.slice(0, 60)}" at ${GLib.DateTime.new_from_unix_local(e.time).format('%H:%M:%S')}`);
        }
    }
    for (const s of byPid.values())
        s.reasons = [...new Set(s.reasons)];
    return [...byPid.values()].sort((a, b) => b.score - a.score).slice(0, 10)
        .map(s => ({...s, score: Math.round(s.score * 10) / 10}));
}

async function saveScreenshot(path) {
    const file = Gio.File.new_for_path(path);
    const stream = file.replace(null, false, Gio.FileCreateFlags.PRIVATE, null);
    try {
        await new Shell.Screenshot().screenshot(false, stream);
    } finally {
        stream.close(null);
    }
}

async function runCommand(argv) {
    try {
        const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        const [out] = await p.communicate_utf8_async(null, null);
        return out ?? '';
    } catch (e) {
        return `(${argv[0]} failed: ${e.message})\n`;
    }
}

function deleteTree(file) {
    try {
        const en = file.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let info;
        while ((info = en.next_file(null))) {
            const child = file.get_child(info.get_name());
            if (info.get_file_type() === Gio.FileType.DIRECTORY)
                deleteTree(child);
            else
                child.delete(null);
        }
        en.close(null);
        file.delete(null);
    } catch (e) {
        console.error(`ScreenGuard: could not delete ${file.get_path()}: ${e.message}`);
    }
}

class GrowthWatch {
    constructor(guard, path) {
        this._guard = guard;
        this._path = path;
        this._spikesDir = GLib.build_filenamev([GLib.path_get_dirname(path), 'spikes']);
        this._samples = [];
        this._events = [];
        this._spike = null;
        this._signals = [];
        this._pendingNames = new Set();
        this._dimmer = {gains: null, changes: []};

        const on = (obj, sig, fn) => this._signals.push([obj, obj.connect(sig, fn)]);
        // A new window has no title or app yet; name it a moment later.
        on(global.display, 'window-created', (_d, w) => {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                this._pendingNames.delete(id);
                this._event(`opened ${label(w)}`);
                return GLib.SOURCE_REMOVE;
            });
            this._pendingNames.add(id);
        });
        on(global.display, 'notify::focus-window', () => this._event(`focus ${label(global.display.focus_window)}`));
        on(global.display, 'in-fullscreen-changed', () => {
            const fs = global.display.list_all_windows().filter(w => w.is_fullscreen());
            this._event(fs.length ? `fullscreen: ${fs.map(label).join(', ')}` : 'fullscreen ended');
        });
        on(Main.layoutManager, 'monitors-changed', () => this._event('monitors changed'));
        on(Main.sessionMode, 'updated', () => this._event(Main.sessionMode.isLocked ? 'screen locked' : 'session mode changed'));
        on(Main.messageTray, 'source-added', (_t, source) => this._watchSource(source));
        for (const source of Main.messageTray.getSources())
            this._watchSource(source);

        this._dimmerSub = Gio.DBus.session.signal_subscribe(DIMMER[0], DIMMER[2], 'StateChanged', DIMMER[1], null,
            Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
                try {
                    this._noteDimmer(JSON.parse(params.deepUnpack()[0]));
                } catch {}
            });

        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });
    }

    destroy() {
        GLib.source_remove(this._timer);
        Gio.DBus.session.signal_unsubscribe(this._dimmerSub);
        for (const id of this._pendingNames)
            GLib.source_remove(id);
        this._pendingNames.clear();
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        if (this._spike)
            this._finish(Math.floor(Date.now() / 1000), true);
    }

    // Forget a climb in progress and start measuring again.
    reset() {
        this._spike = null;
        this._samples = [];
    }

    get spike() {
        return this._spike;
    }

    _watchSource(source) {
        this._signals.push([source, source.connect('notification-added', (_s, n) =>
            this._event(`notification from ${source.title ?? '?'}: ${(n.title ?? '').slice(0, 60)}`))]);
        // A source is destroyed when its last notification goes; drop its handler with it.
        const id = source.connect('destroy', () => {
            this._signals = this._signals.filter(([obj]) => obj !== source);
            source.disconnect(id);
        });
    }

    _noteDimmer(state) {
        const gains = (state.gains ?? []).map(g => g.toFixed(3)).join(',');
        if (gains === this._dimmer.gains)
            return;
        const first = this._dimmer.gains === null;
        this._dimmer.gains = gains;
        this._dimmer.state = state;
        const now = Math.floor(Date.now() / 1000);
        this._dimmer.changes.push(now);
        this._dimmer.changes = this._dimmer.changes.filter(t => t > now - RATE_WINDOW_SECONDS);
        // During a fade the tint changes every couple of seconds; one event a minute is plenty.
        if (!first && (!this._dimmer.lastEvent || now - this._dimmer.lastEvent >= 60)) {
            this._dimmer.lastEvent = now;
            this._event(`tint changed to ${Math.round(state.night_kelvin ?? 0)}K, gains ${gains}`);
        }
    }

    _event(what) {
        const now = Math.floor(Date.now() / 1000);
        this._events.push({time: now, what});
        while (this._events.length && this._events[0].time < now - EVENT_KEEP_SECONDS)
            this._events.shift();
        this._spike?.events.push({time: now, what});
    }

    _poll() {
        const now = Math.floor(Date.now() / 1000);
        const mb = shellResidentMB() - (this._selfMB ?? 0);
        this._samples.push({time: now, mb});
        while (this._samples.length && this._samples[0].time < now - RATE_WINDOW_SECONDS)
            this._samples.shift();
        const growth = mb - Math.min(...this._samples.map(s => s.mb));

        // Test hook (inert unless set): stop after this many spikes.
        const maxSpikes = Number(GLib.getenv('SCREENGUARD_TEST_MAX_SPIKES') ?? 0);
        if (!this._spike && growth >= ALARM_MB && !(maxSpikes && (this._spikeCount ?? 0) >= maxSpikes)) {
            this._spikeCount = (this._spikeCount ?? 0) + 1;
            const startMB = Math.min(...this._samples.map(s => s.mb));
            const id = now;
            const dir = GLib.build_filenamev([this._spikesDir,
                GLib.DateTime.new_from_unix_local(id).format('%Y-%m-%d_%H-%M-%S')]);
            GLib.mkdir_with_parents(dir, 0o700);
            this._spike = {
                id, dir, start: this._samples.find(s => s.mb === startMB).time, startMB,
                peakRate: growth, events: [], steps: [], shots: [], before: [...this._events],
                procs: listProcesses(), procsTime: GLib.get_monotonic_time(),
            };
            this._pruneSpikes();
            this._shot(this._spike, 'start');
            this._snapshot(now, mb, growth).then(snap => {
                appendLine(this._path, {type: 'spike-start', id, dir, ...snap});
                this._guard.onSpike(snap);
            }).catch(e => console.error(`ScreenGuard: spike snapshot failed: ${e.message}`));
        }
        if (!this._spike)
            return;
        this._spike.peakRate = Math.max(this._spike.peakRate, growth);
        this._spike.lastMB = mb;
        this._spike.steps.push([now, mb]);
        const minutes = Math.floor((now - this._spike.id) / 60);
        if (minutes >= 1 && minutes <= SHOTS_DURING && !this._spike.shots.some(x => x.name === `${minutes}min`))
            this._shot(this._spike, `${minutes}min`);
        if (growth < QUIET_MB && now - this._spike.id >= RATE_WINDOW_SECONDS)
            this._finish(now);
    }

    _finish(now, shuttingDown = false) {
        const s = this._spike;
        this._spike = null;
        const endMB = s.lastMB ?? shellResidentMB();
        const seconds = (GLib.get_monotonic_time() - s.procsTime) / 1e6;
        const suspects = rankSuspects(s.procs, listProcesses(), seconds, [...s.before, ...s.events]);
        const record = {
            type: 'spike-end', id: s.id, dir: s.dir, time: now, start: s.start,
            seconds: now - s.start, startMB: s.startMB, endMB, grewMB: endMB - s.startMB,
            peakPerMinuteMB: s.peakRate,
            focus: label(global.display.focus_window),
            fullscreen: global.display.list_all_windows().filter(w => w.is_fullscreen()).map(label),
            suspects,
            events: s.events,
            steps: s.steps,
        };
        const write = () => {
            // A reset during the climb moved its folder away; drop the record with it.
            if (!GLib.file_test(s.dir, GLib.FileTest.IS_DIR))
                return;
            record.shots = s.shots.filter(x => x.ok).map(x => x.file);
            appendLine(this._path, record);
            GLib.file_set_contents(GLib.build_filenamev([s.dir, 'report.json']), JSON.stringify(record, null, 2));
        };
        if (shuttingDown) {
            write();
            return;
        }
        this._saveLogs(s, now).finally(() => this._shot(s, 'end').finally(() => {
            write();
            this._guard.onSpikeEnd(endMB - s.startMB, now - s.start, s.dir);
        }));
    }

    _shot(spike, name) {
        const entry = {name, file: `${name}.png`, ok: false};
        spike.shots.push(entry);
        const before = shellResidentMB();
        return saveScreenshot(GLib.build_filenamev([spike.dir, entry.file]))
            .then(() => {
                entry.ok = true;
                this._selfMB = (this._selfMB ?? 0) + Math.max(0, shellResidentMB() - before);
            })
            .catch(e => console.error(`ScreenGuard: spike screenshot failed: ${e.message}`));
    }

    // The user journal (and kernel log, which shows GPU driver errors) from 3 minutes before the spike to its end.
    async _saveLogs(spike, now) {
        const since = `@${spike.start - EVENT_KEEP_SECONDS}`, until = `@${now + 5}`;
        const user = await runCommand(['journalctl', '--user', '--no-pager', '-o', 'short-precise',
            '--since', since, '--until', until, '-n', '800']);
        const kernel = await runCommand(['journalctl', '-k', '--no-pager', '-o', 'short-precise',
            '--since', since, '--until', until, '-n', '200']);
        const procs = await runCommand(['ps', '-u', `${myUid}`, '-o', 'pid,ppid,lstart,%cpu,rss,args', '--sort=-%cpu']);
        GLib.file_set_contents(GLib.build_filenamev([spike.dir, 'journal.txt']),
            `=== Your session log ===\n${user}\n=== Kernel log ===\n${kernel}`);
        GLib.file_set_contents(GLib.build_filenamev([spike.dir, 'processes.txt']), procs);
    }

    _pruneSpikes() {
        try {
            const dir = Gio.File.new_for_path(this._spikesDir);
            const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            const names = [];
            let info;
            while ((info = en.next_file(null)))
                names.push(info.get_name());
            en.close(null);
            names.sort();
            for (const n of names.slice(0, Math.max(0, names.length - SPIKES_KEEP)))
                deleteTree(dir.get_child(n));
        } catch {}
    }

    async _snapshot(now, mb, growth) {
        const windows = global.display.list_all_windows()
            .filter(w => !w.skip_taskbar || w.is_fullscreen())
            .map(describeWindow);
        let dimmer = this._dimmer.state ?? null;
        try {
            const reply = await Gio.DBus.session.call(DIMMER[0], DIMMER[1], DIMMER[2], 'GetState', null,
                new GLib.VariantType('(s)'), Gio.DBusCallFlags.NO_AUTO_START, 1000, null);
            dimmer = JSON.parse(reply.deepUnpack()[0]);
        } catch {}
        let idleSeconds = null;
        try {
            idleSeconds = Math.round(global.backend.get_core_idle_monitor().get_idletime() / 1000);
        } catch {}
        return {
            time: now,
            shellMB: shellPrivateMB(),
            residentMB: mb,
            grewLastMinuteMB: growth,
            focus: describeWindow(global.display.focus_window),
            fullscreen: windows.filter(w => w.fullscreen),
            windows,
            dimmer: dimmer && {
                kelvin: dimmer.night_kelvin, gains: dimmer.gains, level: dimmer.effective_level,
                changesLastMinute: this._dimmer.changes.filter(t => t > now - RATE_WINDOW_SECONDS).length,
            },
            locked: Main.sessionMode.isLocked,
            idleSeconds,
            recentCaptures: this._guard.recent.filter(e => e.time >= now - EVENT_KEEP_SECONDS)
                .map(e => `${e.name}: ${e.what} (${e.result})`),
            before: [...this._events],
        };
    }
}

const MEASURE_MS = 2500;
// How often to sample the shell's memory into memory.jsonl, for growth no capture explains.
const SAMPLE_SECONDS = 300;

export default class ScreenGuard extends Extension {
    enable() {
        this.counts = {allowed: 0, denied: 0, missed: 0, casts: 0};
        this.recent = [];
        this._pending = [];
        this._waiters = [];
        this._asking = new Map();
        this._timers = new Set();

        const state = GLib.build_filenamev([GLib.get_user_state_dir(), 'screenguard']);
        const config = GLib.build_filenamev([GLib.get_user_config_dir(), 'screenguard']);
        GLib.mkdir_with_parents(state, 0o700);
        GLib.mkdir_with_parents(config, 0o700);
        this.logPath = GLib.build_filenamev([state, 'log.jsonl']);
        this._memPath = GLib.build_filenamev([state, 'memory.jsonl']);
        this._alarmPath = GLib.build_filenamev([state, 'alarms.jsonl']);
        this._seenPath = GLib.build_filenamev([state, 'seen.json']);
        this._permsPath = GLib.build_filenamev([config, 'permissions.json']);
        this._loadPerms();
        this._loadMissed();

        this._stateDir = state;
        this._resetPath = GLib.build_filenamev([state, 'reset-request']);

        // The viewer edits answers, marks missed prompts as seen and asks for resets; pick those up.
        this._monitors = [this._permsPath, this._seenPath, this._resetPath].map(path => {
            const m = Gio.File.new_for_path(path).monitor_file(Gio.FileMonitorFlags.NONE, null);
            m.connect('changed', (_m, _f, _o, ev) => {
                if (ev !== Gio.FileMonitorEvent.CHANGES_DONE_HINT && ev !== Gio.FileMonitorEvent.CREATED)
                    return;
                if (path === this._resetPath) {
                    if (Gio.File.new_for_path(path).query_exists(null))
                        this.resetHistory();
                    return;
                }
                if (path === this._permsPath)
                    this._loadPerms();
                else
                    this._loadMissed();
                this._indicator?.refresh();
            });
            return m;
        });

        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._sample();
        let ticks = 0;
        this._memTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            this._indicator.refresh();
            if (++ticks % (SAMPLE_SECONDS / 60) === 0)
                this._sample();
            return GLib.SOURCE_CONTINUE;
        });

        this._watcher = new PortalWatcher(msg => this._onPortalRequest(msg));
        this._wrapService();
        this._growth = new GrowthWatch(this, this._alarmPath);
    }

    disable() {
        this._growth?.destroy();
        this._growth = null;
        this._spikeNotification?.destroy();
        this._spikeNotification = null;
        this._unwrapService();
        this._watcher?.destroy();
        this._watcher = null;
        if (this._memTimer)
            GLib.source_remove(this._memTimer);
        this._memTimer = 0;
        for (const id of this._timers)
            GLib.source_remove(id);
        this._timers.clear();
        for (const w of this._waiters)
            w(null);
        this._waiters = [];
        for (const m of this._monitors ?? [])
            m.cancel();
        this._monitors = null;
        this._indicator?.destroy();
        this._indicator = null;
    }

    openViewer() {
        try {
            this.openPreferences();
        } catch (e) {
            Main.notifyError('ScreenGuard', `Could not open the viewer: ${e.message}`);
        }
    }

    // ----- the screenshot service -----

    _wrapService() {
        this._service = Main.shellDBusService?._screenshotService;
        if (!this._service) {
            console.error('ScreenGuard: the shell screenshot service was not found; nothing is guarded');
            Main.notifyError('ScreenGuard', 'Could not find the GNOME screenshot service, so screenshots are not being guarded.');
            return;
        }
        const guard = this;
        for (const [method, what] of Object.entries({...GATED, ...LOGGED})) {
            const original = this._service[method];
            if (typeof original !== 'function')
                continue;
            const gated = method in GATED;
            this._service[method] = async function (params, invocation) {
                const verdict = await guard._decide(invocation, what, gated);
                if (!verdict.allow) {
                    guard._record(verdict);
                    invocation.return_error_literal(Gio.IOErrorEnum, Gio.IOErrorEnum.PERMISSION_DENIED,
                        'ScreenGuard: screen capture denied');
                    return undefined;
                }
                const before = shellPrivateMB();
                try {
                    return await original.call(this, params, invocation);
                } finally {
                    guard._measureThenRecord(verdict, before);
                }
            };
        }
    }

    _unwrapService() {
        if (!this._service)
            return;
        for (const method of Object.keys({...GATED, ...LOGGED}))
            delete this._service[method];
        this._service = null;
    }

    // What the shell kept from one capture: its memory a moment after, minus just before.
    _measureThenRecord(verdict, before) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MEASURE_MS, () => {
            this._timers.delete(id);
            const after = shellPrivateMB();
            this._record({...verdict, memBefore: before, memAfter: after, leakMB: after - before});
            return GLib.SOURCE_REMOVE;
        });
        this._timers.add(id);
    }

    async _decide(invocation, what, gated) {
        let who, interactive = false, origin = 'portal';
        try {
            const sender = invocation.get_sender();
            const keysOwner = await nameOwner('org.gnome.SettingsDaemon.MediaKeys');
            if (sender === keysOwner)
                return {who: {name: 'Print Screen key', key: 'keyboard', pid: 0}, what, result: 'allowed (keyboard)', allow: true, origin: 'keyboard'};
            const req = await this._matchPortalRequest();
            if (req) {
                who = req.who;
                interactive = req.interactive;
            } else {
                origin = 'direct';
                who = describePid(await dbusPid(sender));
            }
        } catch (e) {
            console.error(`ScreenGuard: ${e.message}`);
            who = {key: 'unknown', name: 'An unknown app', pid: 0};
        }

        if (!gated || interactive)
            return {who, what, origin, allow: true, result: gated ? 'allowed (user picked it)' : 'logged'};

        const remembered = this.perms[who.key];
        if (remembered) {
            return {who, what, origin, allow: remembered.allow,
                result: remembered.allow ? 'allowed (remembered)' : 'denied (remembered)'};
        }

        // One dialog per app at a time; requests that arrive meanwhile get the same answer.
        let question = this._asking.get(who.key);
        if (!question) {
            question = ask(who, what);
            this._asking.set(who.key, question);
            question.finally(() => this._asking.delete(who.key));
        }
        const answer = await question;
        if (answer.startsWith('always-')) {
            this.perms[who.key] = {allow: answer === 'always-allow', name: who.name, exe: who.exe ?? null, since: Date.now()};
            this._savePerms();
        }
        if (answer === 'missed') {
            this._noteMissed(who, what);
            return {who, what, origin, allow: false, result: 'missed'};
        }
        const allow = answer.endsWith('allow');
        return {who, what, origin, allow, result: allow ? 'allowed' : 'denied'};
    }

    // ----- missed prompts -----

    // One notification per app, updated as it keeps asking, so a night of retries is one entry.
    _noteMissed(who, what) {
        this.missed++;
        this._missedNotes ??= new Map();
        const at = GLib.DateTime.new_now_local().format('%H:%M');
        let note = this._missedNotes.get(who.key);
        if (note) {
            note.count++;
            note.n.set({
                title: `ScreenGuard blocked ${who.name} ${note.count} times`,
                body: `Nobody answered. First at ${note.first}, last at ${at} (${what}). ` +
                    'Open the activity viewer to allow or deny it from now on.',
            });
            note.n.acknowledged = false;
            return;
        }
        const source = MessageTray.getSystemSource();
        const n = new MessageTray.Notification({
            source,
            title: `ScreenGuard blocked ${who.name}`,
            body: `It asked to capture ${what} at ${at} and nobody answered. ` +
                'Open the activity viewer to allow or deny it from now on.',
            urgency: MessageTray.Urgency.HIGH,
            resident: true,
        });
        n.addAction('Open viewer', () => this.openViewer());
        note = {n, count: 1, first: at};
        this._missedNotes.set(who.key, note);
        n.connect('destroy', () => this._missedNotes?.delete(who.key));
        source.addNotification(n);
    }

    _loadMissed() {
        let seen = 0;
        try {
            seen = JSON.parse(readText(this._seenPath) ?? '{}').missedSeenUntil ?? 0;
        } catch {}
        this._missedSeenUntil = seen;
        // Count missed prompts in the log since the viewer last showed them.
        let n = 0;
        for (const line of (readText(this.logPath) ?? '').split('\n').slice(-5000)) {
            if (!line.includes('"missed"'))
                continue;
            try {
                const e = JSON.parse(line);
                if (e.result === 'missed' && e.time > seen)
                    n++;
            } catch {}
        }
        this.missed = n;
    }

    // ----- matching portal requests to the shell calls they cause -----

    async _onPortalRequest(msg) {
        const pid = await dbusPid(msg.sender);
        const who = describePid(pid);
        if (msg.iface === 'org.freedesktop.portal.Screenshot') {
            if (msg.member !== 'Screenshot' && msg.member !== 'PickColor')
                return;
            const req = {who, interactive: msg.interactive, time: GLib.get_monotonic_time()};
            const waiter = this._waiters.shift();
            if (waiter)
                waiter(req);
            else
                this._pending.push(req);
            return;
        }
        // Screencasts and remote desktop run in Mutter: report them, they cannot be blocked here.
        // The portal's own calls into Mutter repeat a request already reported from the app itself.
        if (/xdg-desktop-portal/.test(who.exe ?? who.name))
            return;
        if (/CreateSession|Start$|SelectSources|RecordMonitor|RecordWindow|RecordArea|RecordVirtual/.test(msg.member)) {
            const kind = msg.iface.includes('RemoteDesktop') ? 'remote desktop' : 'screencast';
            if (msg.member === 'CreateSession')
                this.counts.casts++;
            this._record({who, what: `${kind} (${msg.member})`, result: 'reported', origin: 'monitor', allow: true});
            if (msg.member === 'CreateSession' || msg.member === 'Start')
                Main.notify(`ScreenGuard: ${who.name}`, `Started a ${kind} session (process ${who.pid}).`);
        }
    }

    _matchPortalRequest() {
        const now = GLib.get_monotonic_time();
        this._pending = this._pending.filter(r => now - r.time < MATCH_MS * 1000);
        if (this._pending.length)
            return Promise.resolve(this._pending.shift());
        // The shell call can arrive before dbus-monitor's line is read: wait a moment for it.
        return new Promise(resolve => {
            const waiter = req => {
                GLib.source_remove(timer);
                resolve(req);
            };
            const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MATCH_MS, () => {
                this._waiters = this._waiters.filter(w => w !== waiter);
                resolve(null);
                return GLib.SOURCE_REMOVE;
            });
            this._waiters.push(waiter);
        });
    }

    // ----- records -----

    _record(v) {
        const who = v.who;
        const entry = {
            time: Math.floor(Date.now() / 1000), name: who.name, key: who.key, pid: who.pid,
            exe: who.exe ?? null, cmdline: who.cmdline ?? null, what: v.what, result: v.result, origin: v.origin,
            shellMB: v.memAfter ?? shellPrivateMB(),
        };
        if (v.leakMB !== undefined)
            Object.assign(entry, {memBefore: v.memBefore, memAfter: v.memAfter, leakMB: v.leakMB});
        if (v.result === 'missed')
            this.counts.missed++;
        else if (v.result.startsWith('allowed'))
            this.counts.allowed++;
        else if (v.result.startsWith('denied'))
            this.counts.denied++;
        this.recent.push(entry);
        if (this.recent.length > LOG_KEEP)
            this.recent.shift();
        appendLine(this.logPath, entry);
        this._indicator?.flash();
        this._indicator?.refresh();
    }

    // A fast climb has started: say so once, and keep the notification updated until it ends.
    onSpike(snap) {
        this._sample();
        const where = snap.fullscreen.length ? `${snap.fullscreen[0].app} was fullscreen`
            : snap.focus ? `${snap.focus.app} was focused` : 'no window was focused';
        const body = `It grew ${snap.grewLastMinuteMB} MB in a minute while ${where}. What was happening is saved; open the viewer to see it.`;
        this._spikeNotification?.destroy();
        const source = MessageTray.getSystemSource();
        const n = new MessageTray.Notification({source, title: 'gnome-shell memory is climbing fast', body,
            urgency: MessageTray.Urgency.NORMAL, resident: true});
        n.addAction('Open viewer', () => this.openViewer());
        n.connect('destroy', () => {
            if (this._spikeNotification === n)
                this._spikeNotification = null;
        });
        this._spikeNotification = n;
        source.addNotification(n);
        this._indicator?.refresh();
    }

    onSpikeEnd(grewMB, seconds, dir) {
        this._sample();
        const n = this._spikeNotification;
        if (n) {
            n.set({title: 'gnome-shell memory climbed', body: `${n.body}\nIt stopped after ${Math.max(1, Math.round(seconds / 60))} min, +${grewMB} MB in all. Screenshots, log and suspects are saved.`});
            n.addAction('Open folder', () => Gio.AppInfo.launch_default_for_uri(
                Gio.File.new_for_path(dir).get_uri(), global.create_app_launch_context(0, -1)));
        }
        this._indicator?.refresh();
    }

    // Start the history again from now. The old records are moved aside, not deleted; remembered
    // answers are kept.
    resetHistory() {
        const state = Gio.File.new_for_path(this._stateDir);
        const stamp = GLib.DateTime.new_now_local().format('%Y-%m-%d_%H-%M-%S');
        const archive = state.get_child('archive').get_child(stamp);
        try {
            GLib.mkdir_with_parents(archive.get_path(), 0o700);
            this._growth?.reset();
            for (const name of ['log.jsonl', 'memory.jsonl', 'alarms.jsonl', 'spikes']) {
                const file = state.get_child(name);
                if (file.query_exists(null))
                    file.move(archive.get_child(name), Gio.FileCopyFlags.NONE, null, null);
            }
            GLib.file_set_contents(state.get_child('since.json').get_path(),
                JSON.stringify({since: Math.floor(Date.now() / 1000)}));
            const request = state.get_child('reset-request');
            if (request.query_exists(null))
                request.delete(null);
        } catch (e) {
            console.error(`ScreenGuard: reset failed: ${e.message}`);
            Main.notify('ScreenGuard', `Reset failed: ${e.message}`);
            return;
        }
        this.counts = {allowed: 0, denied: 0, missed: 0, casts: 0};
        this.recent = [];
        for (const note of [...(this._missedNotes?.values() ?? [])])
            note.n.destroy();
        this._spikeNotification?.destroy();
        this._sample();
        this._loadMissed();
        this._indicator?.refresh();
        Main.notify('ScreenGuard', 'History reset. Everything shown from now on happened after this point.');
    }

    _sample() {
        appendLine(this._memPath, {time: Math.floor(Date.now() / 1000), shellMB: shellPrivateMB()});
    }

    forget(key) {
        delete this.perms[key];
        this._savePerms();
        this._indicator?.refresh();
    }

    _loadPerms() {
        try {
            this.perms = JSON.parse(readText(this._permsPath) ?? '{}');
        } catch {
            this.perms ??= {};
        }
    }

    _savePerms() {
        try {
            GLib.file_set_contents(this._permsPath, JSON.stringify(this.perms, null, 2));
        } catch (e) {
            console.error(`ScreenGuard: could not save permissions: ${e.message}`);
        }
    }
}

function appendLine(path, obj) {
    try {
        const out = Gio.File.new_for_path(path).append_to(Gio.FileCreateFlags.PRIVATE, null);
        out.write_all(new TextEncoder().encode(`${JSON.stringify(obj)}\n`), null);
        out.close(null);
    } catch (e) {
        console.error(`ScreenGuard: could not write ${path}: ${e.message}`);
    }
}
