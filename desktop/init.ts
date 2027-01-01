import plugin from '@opencode/plugin';
import ui from '@opencode/ui';
import config from './config.ts';

type Time = number | null;
type Viewer = { workspace: string; viewer: string; ca?: string };
type Settings = {
  node: string; cli: string; workspaces?: Viewer[];
  viewer?: string; ca?: string; // Original single-viewer configuration.
};
type Agent = {
  presence: 'online' | 'stale' | 'offline' | 'unknown';
  alias: string; state: string; seenAt: Time; pending: number; unanswered: number;
  lastBlockerAt: Time; focus: string; focusAt: Time;
};
type Item = { id: number; title: string; assignee: string; state: string };
type Work = Item & {
  version: number; link: string; next: string; waitingOn: string; evidence: string; updatedAt: number;
};
type Activity = Item & { workId: number; actor: string; createdAt: number };
type Snapshot = {
  workspace: string; coordinator: string | null; agents: Agent[]; work: Work[]; activity: Activity[];
  nextBefore: number | null; nextActivityBefore: number | null;
};

const id = (n: number) => Number.isSafeInteger(n) && n > 0;
const time = (n: Time) => n === null || (Number.isSafeInteger(n) && n >= 0);
const text = (s: string) => typeof s === 'string';
const item = (w: Item) => id(w.id) && [w.title, w.assignee, w.state].every(text);

function viewers(settings: Settings, windows: boolean): Viewer[] {
  const absolute = (path: string) => typeof path === 'string' &&
    (windows ? /^[A-Za-z]:[\\/]/.test(path) : path.startsWith('/'));
  const { node, cli, workspaces, viewer, ca } = settings;
  if (!absolute(node) || !absolute(cli)) return [];
  if (workspaces === undefined) {
    if (!viewer || !absolute(viewer) || (ca && !absolute(ca))) return [];
    return [{ workspace: '', viewer, ca }];
  }
  if (!Array.isArray(workspaces)) return [];
  const names = new Set<string>();
  const files = new Set<string>();
  for (const entry of workspaces) {
    if (!entry || !absolute(entry.viewer) || (entry.ca && !absolute(entry.ca))) return [];
    const name = entry.workspace;
    if (!text(name) || name.length > 96 || !/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/.test(name)) return [];
    if (names.has(name) || files.has(entry.viewer)) return [];
    names.add(name);
    files.add(entry.viewer);
  }
  return workspaces;
}

function parse(stdout: string): Snapshot {
  const s: Snapshot = JSON.parse(stdout);
  if (!text(s.workspace) || !s.workspace || (s.coordinator !== null && !text(s.coordinator)) ||
    (s.nextBefore !== null && !id(s.nextBefore)) ||
    (s.nextActivityBefore !== null && !id(s.nextActivityBefore)) ||
    !s.agents.every(a => [a.alias, a.state, a.focus].every(text) &&
      ['online', 'stale', 'offline', 'unknown'].includes(a.presence) &&
      [a.seenAt, a.lastBlockerAt, a.focusAt].every(time) &&
      [a.pending, a.unanswered].every(n => Number.isSafeInteger(n) && n >= 0)) ||
    !s.work.every(w => item(w) && id(w.version) && Number.isSafeInteger(w.updatedAt) &&
      [w.link, w.next, w.waitingOn, w.evidence].every(text)) ||
    !s.activity.every(e => item(e) && id(e.workId) && text(e.actor) && Number.isSafeInteger(e.createdAt))) {
    throw new Error('Invalid overview');
  }
  return s;
}

function line(value: string, color: SemanticToken = 'text-base') {
  return ui.text(value, { color, wrap: true, selectable: true });
}

function caption(value: string) {
  return ui.text(value, { size: 12, color: 'text-weak', wrap: true, selectable: true });
}

function heading(value: string) {
  return ui.text(value, { weight: 'semibold', color: 'text-strong', wrap: true, shrink: true, grow: 1 });
}

function card(title: string, state: string, children: UiNode[]) {
  const tone = state === 'blocked' ? 'danger'
    : state === 'verified' || state === 'available' ? 'success'
    : state === 'awaiting_reply' || state === 'busy' ? 'warning'
    : state === 'ready_for_review' || state === 'in_progress' ? 'accent' : undefined;
  const label = state ? state[0].toUpperCase() + state.slice(1).replaceAll('_', ' ') : 'Unknown';
  return ui.col({ gap: 7, pad: 12, fill: 'surface-1', radius: 8 }, [
    ui.row({ gap: 8, align: 'center', wrap: true }, [
      heading(title), ui.pill({ text: label, tone }),
    ]),
    ...children,
  ]);
}

function emptyView() {
  return {
    snapshot: null as Snapshot | null, refreshed: null as Time, failure: '',
    tab: 'Overview', selected: null as number | null,
    before: null as number | null, activityBefore: null as number | null,
  };
}

export default plugin.defineWindow(ctx => {
  const process = ctx.GetService('Process');
  const clock = ctx.GetService('System');
  const i18n = ctx.GetService('I18n');
  const changed = ctx.CreateSignal();
  const date = (ms: Time) => ms === null ? 'Unknown' : i18n.Date(ms, 'monthDayTime');

  // Only the operator's local module supplies paths. Ignore ctx.options and panel props.
  const { node, cli } = config;
  const app = ctx.GetService('App');
  const layout = ctx.GetService('Layout');
  const entries = viewers(config, app.Platform === 'windows').map(entry => ({ ...entry, ...emptyView() }));
  const configured = entries.length > 0;
  let active = entries[0] ?? { workspace: '', viewer: '', ...emptyView() };
  let generation = 0;
  let busy = false;
  let page = 'current';

  function switchWorkspace(value?: string) {
    const entry = entries.find(item => item.workspace === value);
    if (!entry || entry === active) return;
    generation++;
    stopLive();
    active = entry;
    busy = false;
    page = 'current';
    syncLive();
    return refresh();
  }

  // Opening the panel reads once. Only opted-in tabs repeat this check.
  const timers = new Map<string, number>();
  let visible = true;
  let stream: ProcessHandle | undefined;
  let watching: number | undefined;
  let connected = false;
  let queued = false;
  let retryAt = 0;
  app.VisibilityChanged.Connect(shown => { visible = shown; syncLive(); });
  app.RouteChanged?.Connect(() => syncLive());

  function stopLive() {
    const previous = stream;
    stream = undefined;
    queued = false;
    connected = false;
    previous?.Kill();
    if (previous) changed.Fire();
  }

  function liveVisible() {
    const id = app.Route().sessionId;
    return visible && id && timers.has(id) && layout.PanelState('overview') === 'visible';
  }

  // Keep viewer credentials and private CA handling inside the trusted CLI.
  // Its line-buffered stdout is a hint only. All data comes through overview.
  function syncLive() {
    if (!liveVisible()) return stopLive();
    if (stream || clock.Now() < retryAt || active.failure || !active.snapshot) return;
    const { viewer, ca } = active;
    let child: ProcessHandle;
    try {
      child = process.Spawn({
        program: node, args: [cli, 'listen', viewer], env: ca ? { NODE_EXTRA_CA_CERTS: ca } : {},
      });
    } catch { retryAt = clock.Now() + 30_000; return; }
    stream = child;
    child.Output.Connect((channel, line) => {
      if (stream !== child || channel !== 'stdout') return;
      const hint = line.trim();
      if (hint === 'rejected') return rejected();
      if (!liveVisible()) return stopLive();
      if (!['ready', 'changed', 'offline'].includes(hint)) return;
      connected = hint !== 'offline';
      changed.Fire();
      if (!connected || page !== 'current') return;
      if (busy) queued = true;
      else return refresh();
    });
    child.Exited.Connect(exit => {
      if (stream !== child) return;
      stream = undefined;
      connected = false;
      if (exit.code === 2) return rejected();
      retryAt = clock.Now() + 30_000;
      changed.Fire();
    });
  }

  function rejected() {
    generation++;
    busy = false;
    stopLive();
    Object.assign(active, emptyView(), { failure: 'Broker rejected viewer access. Check the viewer file and refresh.' });
    page = 'current';
    changed.Fire();
  }

  function refreshVisible(sessionId: string) {
    if (!visible || page !== 'current' || app.Route().sessionId !== sessionId) return;
    if (layout.PanelState('overview') === 'visible') return refresh();
  }

  function autoRefresh(sessionId: string, enabled: boolean) {
    if (enabled === timers.has(sessionId) || !configured) return;
    if (enabled) {
      timers.set(sessionId, setInterval(() => refreshVisible(sessionId), 60_000));
      // The host has no panel blur signal; check local visibility only.
      watching ??= setInterval(syncLive, 1000);
    } else {
      clearInterval(timers.get(sessionId));
      timers.delete(sessionId);
      if (!timers.size) { clearInterval(watching); watching = undefined; }
    }
    syncLive();
    changed.Fire();
  }

  // The selector chooses a direction. Only validated broker IDs can reach argv.
  function cursor(section: string, current: number | null, older?: number | null) {
    if (active.tab !== section || page === 'current') return current;
    return page === 'older' ? older ?? null : null;
  }

  async function refresh() {
    if (busy || !configured) return;
    const request = generation;
    const source = active;
    const { viewer, ca, workspace, snapshot, before, activityBefore } = source;
    const workCursor = cursor('Work', before, snapshot?.nextBefore);
    const eventCursor = cursor('Activity', activityBefore, snapshot?.nextActivityBefore);
    const args = [cli, 'overview', viewer];
    if (workCursor !== null) args.push('--before', String(workCursor));
    if (eventCursor !== null) args.push('--activity-before', String(eventCursor));

    // A late denial must evict the old cache, but never a newer successful read.
    function discard(failure: string) {
      if (source.snapshot !== snapshot) return;
      Object.assign(source, emptyView(), { failure });
      if (source === active) {
        stopLive();
        page = 'current';
        if (request !== generation) changed.Fire();
      }
    }

    busy = true;
    changed.Fire();
    try {
      const result = await process.RunAsync({
        program: node, args, timeout: 15, env: ca ? { NODE_EXTRA_CA_CERTS: ca } : {},
      });
      if (result.code === 2) {
        discard('Broker rejected viewer access. Check the viewer file and refresh.');
        return;
      }
      if (!result.ok || result.timedOut) throw new Error('Refresh failed');
      const next = parse(result.stdout);
      if (workspace && next.workspace !== workspace) {
        discard('Workspace mismatch. Check the selected viewer file.');
        return;
      }
      if (request !== generation) return;
      if (snapshot?.workspace !== next.workspace || workCursor !== before ||
          !next.work.some(w => w.id === source.selected)) source.selected = null;
      source.snapshot = next;
      source.refreshed = clock.Now();
      source.before = workCursor;
      source.activityBefore = eventCursor;
      page = 'current';
      source.failure = '';
    } catch {
      // Never display child output or host exceptions: they may contain private data.
      if (request !== generation) return;
      source.failure = 'Broker unavailable or invalid response. Check the CLI, viewer and connection.';
    } finally {
      if (request === generation) {
        busy = false;
        if (queued) {
          queued = false;
          if (liveVisible() && page === 'current') void refresh();
        }
        changed.Fire();
      }
    }
  }

  function overview(s: Snapshot) {
    return [
      ui.row({ gap: 8, align: 'center', wrap: true, justify: 'between' }, [
        line(`Coordinator: ${s.coordinator ?? 'None'}`), caption('Watches: unknown'),
      ]),
      !s.agents.length && line('No agents.'),
      ...s.agents.map(a => card(a.alias, a.state, [
        caption(`Connection: ${a.presence}`),
        ...(a.focus ? [line(a.focus), caption(`Focus updated ${date(a.focusAt)}`)] : []),
        ui.row({ gap: 8, align: 'center', wrap: true }, [
          ui.badge({ text: `${a.pending} pending`, variant: a.pending ? 'accent' : 'subtle' }),
          ui.badge({ text: `${a.unanswered} unanswered`, variant: a.unanswered ? 'warning' : 'subtle' }),
        ]),
        caption(`Last contact: ${date(a.seenAt)}`),
        ...(a.lastBlockerAt !== null ? [caption(`Last blocker: ${date(a.lastBlockerAt)}`)] : []),
      ])),
    ];
  }

  function pages(current: number | null, older: number | null) {
    if (current === null && older === null) return null;
    const options = [{ value: 'current', label: current === null ? 'Latest page' : `Before #${current}` }];
    if (older !== null) options.push({ value: 'older', label: `Older (before #${older})` });
    if (current !== null) options.push({ value: 'latest', label: 'Latest page' });
    return ui.row({ gap: 8, align: 'center' }, [
      line('On refresh', 'text-weak'),
      ui.select({
        label: 'Page', grow: 1, options, value: page, disabled: busy,
        onChange: event => { page = event.value ?? 'current'; changed.Fire(); },
      }),
    ]);
  }

  function work(s: Snapshot) {
    return [
      pages(active.before, s.nextBefore),
      !s.work.length && line('No work on this page.'),
      ...s.work.map(w => {
        const expanded = w.id === active.selected;
        return card(`#${w.id} · ${w.title}`, w.state, [
          line(`Assigned to ${w.assignee}`),
          ...(w.waitingOn ? [line(`Waiting on: ${w.waitingOn}`, 'status-warning')] : []),
          ...(w.next ? [line(`Next: ${w.next}`)] : []),
          ...(expanded ? [
            ui.divider(),
            caption(`Coordinator: ${s.coordinator ?? 'None'}  ·  Version ${w.version}`),
            line(`Evidence: ${w.evidence || 'None'}`),
            line(`Link: ${w.link || 'None'}`),
          ] : []),
          ui.row({ gap: 8, align: 'center', justify: 'between', wrap: true }, [
            caption(`Updated ${date(w.updatedAt)}`),
            ui.button({
              text: expanded ? 'Hide details' : 'Details', size: 'small', variant: 'outline',
              onPress: () => { active.selected = expanded ? null : w.id; changed.Fire(); },
            }),
          ]),
        ]);
      }),
    ];
  }

  function activity(s: Snapshot) {
    return [
      pages(active.activityBefore, s.nextActivityBefore),
      !s.activity.length && line('No activity on this page.'),
      ...s.activity.map(e => card(`#${e.workId} · ${e.title}`, e.state, [
        line(e.actor === e.assignee ? `By ${e.actor}` : `By ${e.actor}  ·  Assigned to ${e.assignee}`),
        caption(`Event #${e.id}  ·  ${date(e.createdAt)}`),
      ])),
    ];
  }

  ctx.AddPanel({
    id: 'overview', title: 'Yap', description: 'Read-only workspace overview', width: 380,
    onFocus: ({ sessionId }) => refreshVisible(sessionId),
    onClose: ({ sessionId }) => autoRefresh(sessionId, false),
    render: (view, { sessionId }) => view.Memo('yap', `${sessionId}:${changed.Version()}`, () => {
      const { snapshot: s, tab, refreshed, failure } = active;
      const body = !s ? [] : tab === 'Work' ? work(s) : tab === 'Activity' ? activity(s) : overview(s);
      return ui.col({ w: 'full', h: 'full', pad: 12, gap: 8, fill: 'bg-base' }, [
        ui.row({ gap: 8, align: 'center' }, [
          configured && active.workspace ? ui.select({
            label: 'Workspace', grow: 1, shrink: true, value: active.workspace,
            options: entries.map(({ workspace }) => ({ value: workspace, label: workspace })),
            onChange: event => switchWorkspace(event.value),
          }) : ui.text(s?.workspace ?? 'Yap', { grow: 1, shrink: true, weight: 'semibold', wrap: true }),
          ui.button({ text: 'Refresh', onPress: refresh, disabled: busy || !configured, loading: busy }),
        ]),
        ui.row({ gap: 8, align: 'center', justify: 'between', wrap: true }, [
          ui.checkbox({
            text: 'Live updates', checked: timers.has(sessionId), disabled: !configured,
            onChange: event => autoRefresh(sessionId, event.checked === true),
          }),
          timers.has(sessionId) && caption(connected ? 'Connected' : '1 min fallback'),
          refreshed !== null && caption(`Updated ${date(refreshed)}`),
        ]),
        !configured ? line('Check workspace names and absolute paths in config.ts and reload Yap.', 'status-warning')
          : failure ? line((s ? 'Stale · ' : '') + failure, 'status-warning')
          : !s && busy && caption('Loading workspace…'),
        ui.tabs({
          value: tab, variant: 'underline',
          items: ['Overview', 'Work', 'Activity'].map(label => ({ id: label, label })),
          onChange: event => { active.tab = event.value ?? 'Overview'; page = 'current'; changed.Fire(); },
        }),
        ui.col({ key: `${generation}:${tab}`, grow: 1, shrink: true, minH: 0, scrollY: true, gap: 8 }, body),
      ]);
    }),
  });
});
