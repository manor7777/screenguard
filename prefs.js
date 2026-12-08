// ScreenGuard's activity viewer: what asked to capture the screen, what was missed while nobody was
// looking, how much memory each app's captures left behind in gnome-shell, and the remembered answers.
// It only reads the files the extension writes (plus the answers and a "seen" marker it may change).

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const MAX_LINES = 20000;
const ACTIVITY_ROWS = 300;
const MISSED_DAYS = 7;
const CHART_HOURS = 48;
// A drop this large between two samples means gnome-shell restarted (a new login).
const RESTART_DROP = 0.5;

const decoder = new TextDecoder();

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : null;
    } catch {
        return null;
    }
}

function readJsonl(path) {
    const out = [];
    for (const line of (readText(path) ?? '').split('\n').slice(-MAX_LINES)) {
        if (!line)
            continue;
        try {
            out.push(JSON.parse(line));
        } catch {}
    }
    return out;
}

const fmtTime = t => GLib.DateTime.new_from_unix_local(t).format('%H:%M:%S');
const fmtDay = t => GLib.DateTime.new_from_unix_local(t).format('%A %-d %B');
const fmtWhen = t => GLib.DateTime.new_from_unix_local(t).format('%a %-d %b, %H:%M');
const fmtMB = mb => (Math.abs(mb) >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
const esc = s => GLib.markup_escape_text(`${s ?? ''}`, -1);

// A preferences group whose rows can be replaced wholesale.
class Section {
    constructor(page, title, description = null) {
        this.group = new Adw.PreferencesGroup({title, description});
        page.add(this.group);
        this._rows = [];
    }

    clear() {
        for (const r of this._rows)
            this.group.remove(r);
        this._rows = [];
    }

    add(row) {
        this.group.add(row);
        this._rows.push(row);
        return row;
    }

    set visible(v) {
        this.group.visible = v;
    }
}

function infoRow(title, subtitle, value = null) {
    const row = new Adw.ActionRow({title: esc(title), subtitle: esc(subtitle), subtitle_lines: 3});
    if (value !== null)
        row.add_suffix(new Gtk.Label({label: value, css_classes: ['numeric', 'dim-label'], valign: Gtk.Align.CENTER}));
    return row;
}

function resultCss(result) {
    if (result === 'missed')
        return 'warning';
    if (result.startsWith('denied'))
        return 'error';
    if (result.startsWith('allowed'))
        return 'success';
    return 'dim-label';
}

export default class ScreenGuardPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const state = GLib.build_filenamev([GLib.get_user_state_dir(), 'screenguard']);
        const config = GLib.build_filenamev([GLib.get_user_config_dir(), 'screenguard']);
        GLib.mkdir_with_parents(state, 0o700);
        GLib.mkdir_with_parents(config, 0o700);
        this._paths = {
            log: GLib.build_filenamev([state, 'log.jsonl']),
            mem: GLib.build_filenamev([state, 'memory.jsonl']),
            alarms: GLib.build_filenamev([state, 'alarms.jsonl']),
            seen: GLib.build_filenamev([state, 'seen.json']),
            reset: GLib.build_filenamev([state, 'reset-request']),
            since: GLib.build_filenamev([state, 'since.json']),
            perms: GLib.build_filenamev([config, 'permissions.json']),
        };
        window.set_default_size(820, 880);
        window.set_title('ScreenGuard');
        this._pages = [];

        // Missed prompts shown before this visit stay listed, but only newer ones are "new".
        try {
            this._seenBefore = JSON.parse(readText(this._paths.seen) ?? '{}').missedSeenUntil ?? 0;
        } catch {
            this._seenBefore = 0;
        }
        GLib.file_set_contents(this._paths.seen, JSON.stringify({missedSeenUntil: Math.floor(Date.now() / 1000)}));

        this._buildActivity(window);
        this._buildApps(window);
        this._buildMemory(window);
        this._buildAnswers(window);
        this._reload();

        // Test hooks (inert unless set): open on one tab, or cycle through them, for screenshots.
        const testPage = GLib.getenv('SCREENGUARD_TEST_PAGE');
        if (testPage)
            window.set_visible_page(this._pages[Number(testPage)]);
        // Cycle every N seconds.
        const cycle = Number(GLib.getenv('SCREENGUARD_TEST_CYCLE') ?? 0);
        if (cycle > 0) {
            const pages = this._pages;
            let i = 0;
            GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, cycle, () => {
                i = (i + 1) % pages.length;
                window.set_visible_page(pages[i]);
                return GLib.SOURCE_CONTINUE;
            });
        }

        // Live: the log grows while the window is open.
        this._monitors = [this._paths.log, this._paths.mem, this._paths.alarms, this._paths.perms, this._paths.since].map(p => {
            const m = Gio.File.new_for_path(p).monitor_file(Gio.FileMonitorFlags.NONE, null);
            m.connect('changed', () => this._reloadSoon());
            return m;
        });
        window.connect('close-request', () => {
            for (const m of this._monitors)
                m.cancel();
            if (this._reloadId)
                GLib.source_remove(this._reloadId);
            this._reloadId = 0;
            return false;
        });
    }

    // A "Reset history" row at the top of the Activity page; the extension does the work.
    _buildReset(page) {
        this._resetRow = new Adw.ActionRow({title: 'Reset history'});
        const button = new Gtk.Button({label: 'Reset', valign: Gtk.Align.CENTER});
        button.connect('clicked', () => GLib.file_set_contents(this._paths.reset, `${Date.now()}`));
        this._resetRow.add_suffix(button);
        const group = new Adw.PreferencesGroup();
        group.add(this._resetRow);
        page.add(group);
    }

    _fillReset() {
        let since = 0;
        try {
            since = JSON.parse(readText(this._paths.since) ?? '{}').since ?? 0;
        } catch {}
        this._resetRow.subtitle = since
            ? `Showing everything since ${fmtWhen(since)}`
            : 'Never reset. Older records are kept in an archive folder.';
    }

    _reloadSoon() {
        if (this._reloadId)
            return;
        this._reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._reloadId = 0;
            this._reload();
            return GLib.SOURCE_REMOVE;
        });
    }

    _reload() {
        this._log = readJsonl(this._paths.log);
        this._mem = readJsonl(this._paths.mem);
        // Pair each spike's start (with its snapshot) and end (with what happened during it).
        const spikes = new Map();
        for (const a of readJsonl(this._paths.alarms)) {
            const s = spikes.get(a.id) ?? {id: a.id};
            // A half-written or damaged record must not take the whole viewer down.
            if (a.type === 'spike-start')
                s.start = {fullscreen: [], windows: [], before: [], recentCaptures: [], ...a};
            else if (a.type === 'spike-end')
                s.end = a;
            spikes.set(a.id, s);
        }
        this._spikes = [...spikes.values()].sort((a, b) => b.id - a.id);
        try {
            this._perms = JSON.parse(readText(this._paths.perms) ?? '{}');
        } catch {
            this._perms = {};
        }
        this._fillReset();
        this._fillActivity();
        this._fillApps();
        this._fillMemory();
        this._fillAnswers();
    }

    _setAnswer(key, name, exe, allow) {
        this._perms[key] = {allow, name, exe: exe ?? null, since: Date.now()};
        GLib.file_set_contents(this._paths.perms, JSON.stringify(this._perms, null, 2));
        this._reload();
    }

    _forget(key) {
        delete this._perms[key];
        GLib.file_set_contents(this._paths.perms, JSON.stringify(this._perms, null, 2));
        this._reload();
    }

    // ----- Activity -----

    _buildActivity(window) {
        const page = new Adw.PreferencesPage({title: 'Activity', icon_name: 'document-open-recent-symbolic'});
        window.add(page);
        this._pages.push(page);
        this._buildReset(page);
        this._missed = new Section(page, 'Missed prompts',
            `Requests nobody answered in time over the last ${MISSED_DAYS} days. They were blocked; answer them here for next time.`);
        this._summary = new Section(page, 'Last 24 hours');

        const filterGroup = new Adw.PreferencesGroup({title: 'History'});
        this._onlyBlocked = new Adw.SwitchRow({title: 'Only blocked and missed requests'});
        this._onlyBlocked.connect('notify::active', () => this._fillActivity());
        filterGroup.add(this._onlyBlocked);
        page.add(filterGroup);

        this._activityPage = page;
        this._dayGroups = [];
    }

    _fillActivity() {
        const now = Date.now() / 1000;
        const log = this._log;

        // Missed
        this._missed.clear();
        // One row per app: an app that keeps asking all night is one decision, not dozens.
        const byKey = new Map();
        for (const e of log) {
            if (e.result !== 'missed' || now - e.time >= MISSED_DAYS * 86400)
                continue;
            const g = byKey.get(e.key) ?? {e, n: 0, fresh: 0, first: e.time, whats: new Set()};
            g.e = e;
            g.n++;
            g.whats.add(e.what);
            if (e.time > this._seenBefore)
                g.fresh++;
            byKey.set(e.key, g);
        }
        const groups = [...byKey.values()].sort((a, b) => b.e.time - a.e.time);
        this._missed.visible = groups.length > 0;
        for (const {e, n, fresh, first, whats} of groups) {
            const span = n > 1 ? `${n} requests, ${fmtWhen(first)} to ${fmtWhen(e.time)}` : fmtWhen(e.time);
            const row = new Adw.ActionRow({
                title: `${fresh ? `<b>${fresh} new</b>  ` : ''}${esc(e.name)} wanted ${esc([...whats].join(', '))}`,
                subtitle: esc(`${span} · last process ${e.pid}${e.exe ? ` · ${e.exe}` : ''}`),
                subtitle_lines: 3,
            });
            row.add_prefix(new Gtk.Image({icon_name: 'dialog-warning-symbolic', css_classes: ['warning']}));
            const p = this._perms[e.key];
            if (p) {
                row.add_suffix(new Gtk.Label({label: p.allow ? 'Now always allowed' : 'Now always denied', css_classes: ['dim-label'], valign: Gtk.Align.CENTER}));
            } else {
                const box = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
                const allow = new Gtk.Button({label: 'Always Allow', css_classes: ['suggested-action']});
                allow.connect('clicked', () => this._setAnswer(e.key, e.name, e.exe, true));
                const deny = new Gtk.Button({label: 'Always Deny'});
                deny.connect('clicked', () => this._setAnswer(e.key, e.name, e.exe, false));
                box.append(deny);
                box.append(allow);
                row.add_suffix(box);
            }
            this._missed.add(row);
        }

        // Summary
        this._summary.clear();
        const day = log.filter(e => now - e.time < 86400);
        const count = pred => day.filter(pred).length;
        const leaked = day.reduce((s, e) => s + Math.max(0, e.leakMB ?? 0), 0);
        this._summary.add(infoRow('Capture requests',
            `${count(e => e.result.startsWith('allowed'))} allowed · ${count(e => e.result.startsWith('denied'))} denied · ` +
            `${count(e => e.result === 'missed')} missed · ${count(e => e.result === 'reported')} screencast events`,
            `${day.length}`));
        this._summary.add(infoRow('Memory left behind by captures',
            'gnome-shell memory just after each capture, minus just before', fmtMB(leaked)));
        const lastMem = this._mem.at(-1) ?? log.at(-1);
        if (lastMem)
            this._summary.add(infoRow('gnome-shell memory', `last sampled ${fmtWhen(lastMem.time)}`, fmtMB(lastMem.shellMB)));

        // History, by day
        for (const g of this._dayGroups)
            this._activityPage.remove(g);
        this._dayGroups = [];
        let rows = log.slice().reverse();
        if (this._onlyBlocked.active)
            rows = rows.filter(e => e.result === 'missed' || e.result.startsWith('denied'));
        let group = null, groupDay = null;
        for (const e of rows.slice(0, ACTIVITY_ROWS)) {
            const d = fmtDay(e.time);
            if (d !== groupDay) {
                groupDay = d;
                group = new Adw.PreferencesGroup({title: d});
                this._activityPage.add(group);
                this._dayGroups.push(group);
            }
            const leak = e.leakMB !== undefined ? ` · ${e.leakMB >= 0 ? '+' : ''}${fmtMB(e.leakMB)}` : '';
            const row = new Adw.ActionRow({
                title: `${esc(e.name)} · ${esc(e.what)}`,
                subtitle: esc(`${fmtTime(e.time)} · ${e.origin ?? ''}${e.pid ? ` · process ${e.pid}` : ''}${leak}`),
            });
            if (e.exe || e.cmdline)
                row.set_tooltip_text(`${e.exe ?? ''}\n${e.cmdline ?? ''}`.trim());
            row.add_suffix(new Gtk.Label({label: e.result, css_classes: [resultCss(e.result)], valign: Gtk.Align.CENTER}));
            group.add(row);
        }
        if (!rows.length) {
            group = new Adw.PreferencesGroup();
            group.add(infoRow('Nothing logged yet', 'Capture requests will appear here as they happen.'));
            this._activityPage.add(group);
            this._dayGroups.push(group);
        }
    }

    // ----- By app -----

    _buildApps(window) {
        const page = new Adw.PreferencesPage({title: 'By app', icon_name: 'application-x-executable-symbolic'});
        window.add(page);
        this._pages.push(page);
        this._apps = new Section(page, 'Memory left behind, by app',
            'Each capture is measured as gnome-shell\'s memory a moment after it, minus just before. ' +
            'Other activity at the same moment can add noise, so treat these as estimates.');
        this._unexplained = new Section(page, 'Not linked to any capture');
    }

    _fillApps() {
        const byApp = new Map();
        for (const e of this._log) {
            if (e.result === 'reported' && !e.what?.startsWith('screencast') && !e.what?.startsWith('remote'))
                continue;
            const a = byApp.get(e.key) ?? {name: e.name, exe: e.exe, n: 0, allowed: 0, denied: 0, missed: 0, casts: 0, leak: 0, last: 0};
            a.n++;
            if (e.result === 'missed')
                a.missed++;
            else if (e.result === 'reported')
                a.casts++;
            else if (e.result.startsWith('allowed'))
                a.allowed++;
            else if (e.result.startsWith('denied'))
                a.denied++;
            a.leak += Math.max(0, e.leakMB ?? 0);
            a.last = Math.max(a.last, e.time);
            byApp.set(e.key, a);
        }
        this._apps.clear();
        const apps = [...byApp.entries()].sort((x, y) => y[1].leak - x[1].leak || y[1].n - x[1].n);
        if (!apps.length)
            this._apps.add(infoRow('Nothing logged yet', ''));
        let totalLeak = 0;
        for (const [, a] of apps) {
            totalLeak += a.leak;
            const parts = [`${a.allowed} allowed`, `${a.denied} denied`];
            if (a.missed)
                parts.push(`${a.missed} missed`);
            if (a.casts)
                parts.push(`${a.casts} screencast events`);
            const row = infoRow(a.name, `${parts.join(' · ')} · last ${fmtWhen(a.last)}${a.exe ? `\n${a.exe}` : ''}`, `≈ ${fmtMB(a.leak)}`);
            this._apps.add(row);
        }

        // Growth the samples show, minus what captures explain, per login (a restart resets the shell).
        this._unexplained.clear();
        const segs = [];
        let seg = null;
        for (const s of this._mem) {
            if (!seg || s.shellMB < seg.last.shellMB * RESTART_DROP) {
                seg = {first: s, last: s};
                segs.push(seg);
            } else {
                seg.last = s;
            }
        }
        let growth = 0, captured = 0;
        for (const sg of segs) {
            growth += Math.max(0, sg.last.shellMB - sg.first.shellMB);
            captured += this._log.filter(e => e.time >= sg.first.time && e.time <= sg.last.time)
                .reduce((s, e) => s + Math.max(0, e.leakMB ?? 0), 0);
        }
        if (segs.length) {
            this._unexplained.add(infoRow('gnome-shell grew',
                `since ${fmtWhen(segs[0].first.time)}, across ${segs.length} login${segs.length > 1 ? 's' : ''}`, fmtMB(growth)));
            this._unexplained.add(infoRow('Explained by captures', 'the sum of the per-capture measurements in that time', fmtMB(captured)));
            this._unexplained.add(infoRow('Unexplained',
                'growth no capture accounts for: other leaks, caches, or normal use', fmtMB(Math.max(0, growth - captured))));
        } else {
            this._unexplained.add(infoRow('No memory samples yet', 'They are taken every 5 minutes.'));
        }
    }

    // ----- Memory chart -----

    _buildMemory(window) {
        const page = new Adw.PreferencesPage({title: 'Memory', icon_name: 'utilities-system-monitor-symbolic'});
        window.add(page);
        this._pages.push(page);
        const group = new Adw.PreferencesGroup({
            title: `gnome-shell memory, last ${CHART_HOURS} hours`,
            description: 'The line is gnome-shell\'s private memory. Red marks are captures, orange marks are missed prompts, purple bands are fast climbs.',
        });
        page.add(group);
        this._chart = new Gtk.DrawingArea({content_height: 340, hexpand: true, css_classes: ['card']});
        this._chart.set_draw_func((area, cr, w, h) => this._drawChart(area, cr, w, h));
        group.add(this._chart);
        this._spikeSection = new Section(page, 'Fast climbs',
            `Times gnome-shell grew 150 MB or more within a minute, with what the desktop was doing. Expand one for the details.`);
        this._jumps = new Section(page, 'Biggest single jumps');
    }

    // The spike's screenshots as thumbnails; click one to open it full size.
    _shotsRow(dir) {
        const row = new Adw.PreferencesRow({activatable: false});
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6,
            margin_top: 10, margin_bottom: 10, margin_start: 12, margin_end: 12});
        box.append(new Gtk.Label({label: 'Screenshots', xalign: 0}));
        const flow = new Gtk.FlowBox({selection_mode: Gtk.SelectionMode.NONE, min_children_per_line: 3, max_children_per_line: 3, homogeneous: true, column_spacing: 6, row_spacing: 6});
        const order = n => (n === 'start.png' ? 0 : n === 'end.png' ? 99 : parseInt(n) || 50);
        let names = [];
        try {
            const en = Gio.File.new_for_path(dir).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = en.next_file(null))) {
                if (info.get_name().endsWith('.png'))
                    names.push(info.get_name());
            }
            en.close(null);
        } catch {}
        names = names.sort((a, b) => order(a) - order(b));
        for (const n of names) {
            const file = Gio.File.new_for_path(GLib.build_filenamev([dir, n]));
            const pic = new Gtk.Picture({file, content_fit: Gtk.ContentFit.COVER, height_request: 110, can_shrink: true});
            const btn = new Gtk.Button({child: pic, tooltip_text: 'Open full size', css_classes: ['flat']});
            btn.connect('clicked', () => Gio.AppInfo.launch_default_for_uri(file.get_uri(), null));
            const cell = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 2});
            cell.append(btn);
            cell.append(new Gtk.Label({label: n.replace('.png', '').replace('min', ' min in'), css_classes: ['caption', 'dim-label']}));
            flow.append(cell);
        }
        if (!names.length)
            box.append(new Gtk.Label({label: 'None saved', xalign: 0, css_classes: ['dim-label']}));
        box.append(flow);
        row.set_child(box);
        return row;
    }

    _spikeRow(s) {
        const st = s.start, en = s.end;
        const t = st?.time ?? en?.start ?? s.id;
        const grew = en ? `${en.grewMB >= 0 ? '+' : '−'}${fmtMB(Math.abs(en.grewMB))} over ${Math.max(1, Math.round(en.seconds / 60))} min` : 'still climbing';
        const where = st?.fullscreen?.length ? `${st.fullscreen[0].app} fullscreen`
            : st?.focus ? `${st.focus.app} focused` : 'nothing focused';
        const row = new Adw.ExpanderRow({
            title: esc(`${fmtWhen(t)} · ${where}`),
            subtitle: esc(`${grew}${st?.locked ? ' · locked' : ''}${st?.idleSeconds > 300 ? ` · idle ${Math.round(st.idleSeconds / 60)} min` : ''}`),
        });
        const line = (title, text) => {
            const r = new Adw.ActionRow({title: esc(title), subtitle: esc(text), subtitle_lines: 12, subtitle_selectable: true});
            row.add_row(r);
        };
        const dir = en?.dir ?? st?.dir;
        if (dir) {
            row.add_row(this._shotsRow(dir));
            const files = new Adw.ActionRow({title: 'Files'});
            for (const [labelText, name] of [['Session log', 'journal.txt'], ['Processes', 'processes.txt'], ['Folder', '']]) {
                const f = Gio.File.new_for_path(name ? GLib.build_filenamev([dir, name]) : dir);
                const b = new Gtk.Button({label: labelText, valign: Gtk.Align.CENTER, sensitive: f.query_exists(null)});
                b.connect('clicked', () => Gio.AppInfo.launch_default_for_uri(f.get_uri(), null));
                files.add_suffix(b);
            }
            row.add_row(files);
        }
        if (en?.suspects?.length) {
            line('Suspects (most likely first)', en.suspects.map((x, i) =>
                `${i + 1}. ${x.name} (pid ${x.pid}, ${fmtMB(x.rssMB)}): ${x.reasons.join('; ')}\n     ${x.cmdline}`).join('\n'));
        } else if (!en) {
            line('Suspects', 'Worked out when the climb ends.');
        }
        if (st) {
            const w = d => `${d.app}${d.x11 ? ' (X11)' : ''}: ${d.title} [${d.size}${d.fullscreen ? ', fullscreen' : ''}${d.minimized ? ', minimized' : ''}]`;
            line('Focused', st.focus ? w(st.focus) : 'nothing');
            line('Fullscreen', st.fullscreen.length ? st.fullscreen.map(w).join('\n') : 'nothing');
            if (st.dimmer)
                line('DimmerBut', `${st.dimmer.kelvin ? `${Math.round(st.dimmer.kelvin)} K, ` : ''}gains ${(st.dimmer.gains ?? []).map(g => g.toFixed(2)).join(' / ')}, ` +
                    `level ${st.dimmer.level}, ${st.dimmer.changesLastMinute} tint changes in the minute before`);
            line('Captures in the 3 min before', st.recentCaptures.length ? st.recentCaptures.join('\n') : 'none');
            line('What happened in the 3 min before', st.before.length
                ? st.before.map(e => `${fmtTime(e.time)}  ${e.what}`).join('\n') : 'nothing recorded');
        }
        if (en?.events?.length)
            line('What happened while it climbed', en.events.map(e => `${fmtTime(e.time)}  ${e.what}`).join('\n'));
        if (st)
            line('Open windows', st.windows.map(d => `${d.app}${d.x11 ? ' (X11)' : ''}: ${d.title}`).join('\n'));
        return row;
    }

    _fillMemory() {
        this._chart.queue_draw();
        this._spikeSection.clear();
        if (!this._spikes.length)
            this._spikeSection.add(infoRow('None yet', 'Memory is checked every 5 seconds.'));
        for (const s of this._spikes.slice(0, 30))
            this._spikeSection.add(this._spikeRow(s));
        if ((GLib.getenv('SCREENGUARD_TEST_PAGE') || GLib.getenv('SCREENGUARD_TEST_CYCLE')) && this._spikeSection._rows.length)
            this._spikeSection._rows[0].expanded = true;
        this._jumps.clear();
        const big = this._log.filter(e => (e.leakMB ?? 0) > 0).sort((a, b) => b.leakMB - a.leakMB).slice(0, 8);
        if (!big.length)
            this._jumps.add(infoRow('None measured yet', ''));
        for (const e of big)
            this._jumps.add(infoRow(`${e.name} · ${e.what}`, fmtWhen(e.time), `+${fmtMB(e.leakMB)}`));
    }

    _drawChart(area, cr, w, h) {
        const now = Date.now() / 1000;
        const t0 = now - CHART_HOURS * 3600;
        const pts = [...this._mem, ...this._log.filter(e => e.shellMB)]
            .filter(p => p.time >= t0).sort((a, b) => a.time - b.time);
        const fg = area.get_color();
        const pad = {l: 64, r: 16, t: 16, b: 32};
        const W = w - pad.l - pad.r, H = h - pad.t - pad.b;

        cr.setSourceRGBA(fg.red, fg.green, fg.blue, 0.6);
        cr.setFontSize(11);
        if (pts.length < 2) {
            cr.moveTo(pad.l, pad.t + H / 2);
            cr.showText('Not enough samples yet: they are taken every 5 minutes.');
            cr.$dispose();
            return;
        }
        const maxMB = Math.max(...pts.map(p => p.shellMB)) * 1.1 || 1;
        const x = t => pad.l + ((t - t0) / (now - t0)) * W;
        const y = mb => pad.t + H - (mb / maxMB) * H;

        // Grid and labels
        cr.setLineWidth(1);
        for (let i = 0; i <= 4; i++) {
            const mb = (maxMB * i) / 4;
            cr.setSourceRGBA(fg.red, fg.green, fg.blue, 0.12);
            cr.moveTo(pad.l, y(mb));
            cr.lineTo(pad.l + W, y(mb));
            cr.stroke();
            cr.setSourceRGBA(fg.red, fg.green, fg.blue, 0.6);
            cr.moveTo(4, y(mb) + 4);
            cr.showText(fmtMB(mb));
        }
        for (let hrs = 0; hrs <= CHART_HOURS; hrs += 12) {
            const t = now - hrs * 3600;
            cr.moveTo(x(t) - 14, h - 10);
            cr.showText(hrs === 0 ? 'now' : `-${hrs}h`);
        }

        // Fast climbs
        cr.setSourceRGBA(0.57, 0.25, 0.67, 0.25);
        for (const s of this._spikes) {
            const a = s.end?.start ?? s.start?.time ?? s.id;
            const b = s.end?.time ?? now;
            if (b < t0)
                continue;
            cr.rectangle(x(Math.max(a, t0)), pad.t, Math.max(3, x(b) - x(Math.max(a, t0))), H);
            cr.fill();
        }

        // Capture marks
        for (const e of this._log) {
            if (e.time < t0 || !(e.result === 'missed' || e.result.startsWith('allowed')))
                continue;
            if (e.result === 'missed')
                cr.setSourceRGBA(0.9, 0.6, 0.1, 0.8);
            else
                cr.setSourceRGBA(0.88, 0.11, 0.14, 0.45);
            cr.moveTo(x(e.time), pad.t + H);
            cr.lineTo(x(e.time), pad.t + H - 10);
            cr.stroke();
        }

        // The memory line
        cr.setSourceRGBA(0.21, 0.52, 0.89, 1);
        cr.setLineWidth(2);
        let prev = null;
        for (const p of pts) {
            // Don't join across a restart.
            if (prev && p.shellMB < prev.shellMB * RESTART_DROP)
                cr.moveTo(x(p.time), y(p.shellMB));
            else if (prev)
                cr.lineTo(x(p.time), y(p.shellMB));
            else
                cr.moveTo(x(p.time), y(p.shellMB));
            prev = p;
        }
        cr.stroke();
        cr.$dispose();
    }

    // ----- Answers -----

    _buildAnswers(window) {
        const page = new Adw.PreferencesPage({title: 'Answers', icon_name: 'security-high-symbolic'});
        window.add(page);
        this._pages.push(page);
        this._answers = new Section(page, 'Remembered answers',
            'Apps listed here are allowed or denied without asking. Forget one to be asked again next time.');
    }

    _fillAnswers() {
        this._answers.clear();
        const entries = Object.entries(this._perms);
        if (!entries.length)
            this._answers.add(infoRow('None yet', 'Choose "Always Allow" or "Always Deny" in a prompt to add one.'));
        for (const [key, p] of entries) {
            const row = new Adw.ActionRow({
                title: esc(p.name ?? key),
                subtitle: esc(`${p.allow ? 'Always allowed' : 'Always denied'}${p.since ? ` since ${fmtWhen(Math.floor(p.since / 1000))}` : ''}\n${p.exe ?? key}`),
                subtitle_lines: 2,
            });
            row.add_prefix(new Gtk.Image({
                icon_name: p.allow ? 'emblem-ok-symbolic' : 'action-unavailable-symbolic',
                css_classes: [p.allow ? 'success' : 'error'],
            }));
            const flip = new Gtk.Button({label: p.allow ? 'Deny Instead' : 'Allow Instead', valign: Gtk.Align.CENTER});
            flip.connect('clicked', () => this._setAnswer(key, p.name, p.exe, !p.allow));
            const forget = new Gtk.Button({label: 'Forget', valign: Gtk.Align.CENTER, css_classes: ['destructive-action']});
            forget.connect('clicked', () => this._forget(key));
            row.add_suffix(flip);
            row.add_suffix(forget);
            this._answers.add(row);
        }
    }
}
