import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createBroker } from '../src/gateway.mjs';
import { Mailbox } from '../src/mailbox.mjs';
import { issueViewerFile } from '../src/viewer.mjs';

const desktop = new URL('../desktop/', import.meta.url);
const paths = { node: '/local/node', cli: '/local/Yap CLI/bin/yap.mjs', viewer: '/private/a; b.yap', ca: '/private/ca.pem' };
const site = { workspace: 'work/site', viewer: paths.viewer, ca: paths.ca };
const game = { workspace: 'personal/game', viewer: '/private/game.yap' };
const multi = { node: paths.node, cli: paths.cli, workspaces: [site, game] };
const work = {
  id: 7, version: 2, title: 'Test draft', assignee: 'QA', state: 'blocked', link: 'https://example.org/draft',
  next: 'Run checks', waitingOn: 'Build', evidence: 'Test log', updatedAt: 102,
};
const data = {
  workspace: 'test/site', coordinator: 'Lead',
  agents: [{ alias: 'QA', state: 'away', seenAt: 101, pending: 2, unanswered: 4, lastBlockerAt: null,
    focus: 'Test draft', focusAt: 100, presence: 'unknown',
    watch: 'unknown', watchCheckedAt: null, watchDuplicate: false }],
  work: [{ ...work, id: 8, title: 'New draft', evidence: '', link: '' }, work],
  activity: [{ id: 9, workId: 7, title: work.title, actor: 'QA', assignee: 'QA', state: 'blocked', createdAt: 102 }],
  nextBefore: 7, nextActivityBefore: 9,
};
const success = (snapshot = data) => ({ ok: true, code: 0, stdout: JSON.stringify(snapshot) });

// Run the TypeScript entry unmodified under Node 24 in a private mock Desktop folder.
async function host(t, config = paths, streams) {
  const dir = mkdtempSync(join(tmpdir(), 'yap-panel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(desktop, dir, { recursive: true });
  if (config) writeFileSync(join(dir, 'config.ts'), `export default ${JSON.stringify(config)};`);
  function mock(name, code) {
    const pkg = join(dir, 'node_modules', '@opencode', name);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'index.js'), code);
  }
  mock('plugin', 'module.exports = { defineWindow: setup => setup };');
  mock('ui', `
    for (const kind of ['tabs', 'select', 'button', 'divider', 'row', 'col', 'pill', 'badge', 'checkbox']) {
      exports[kind] = (props, children) => ({ kind, ...props, children });
    }
    exports.text = (text, props) => ({ kind: 'text', text, ...props, interactive: !!props?.onLink || !!props?.onPress });
  `);
  const { default: setup } = await import(pathToFileURL(join(dir, 'init.ts')));
  const calls = [];
  let panel, version = 0, output;
  let sessionId = 'ses_other', visibility, routeChanged, dispose;
  const panels = new Map();
  streams ??= [];
  const services = {
    App: {
      Platform: 'macos', Route: () => ({ sessionId }),
      RouteChanged: { Connect: handler => { routeChanged = handler; } },
      VisibilityChanged: { Connect: handler => { visibility = handler; } },
    },
    Layout: { PanelState: (id, session = sessionId) => {
      assert.equal(id, 'overview');
      return panels.get(session) ?? 'closed';
    } },
    System: { Now: () => Date.now() },
    I18n: { Date: ms => `time-${ms}` },
    Process: { Spawn: spec => {
      const child = {
        spec, Kill() { this.killed = true; },
        Output: { Connect(handler) { child.output = handler; } },
        Exited: { Connect(handler) { child.exit = handler; } },
      };
      streams.push(child);
      return child;
    }, async RunAsync(spec) {
      calls.push(spec);
      if (output instanceof Error) throw output;
      if (typeof output === 'function') return output(spec);
      return output;
    } },
  };
  setup({
    options: { node: '/untrusted/node', viewer: '/untrusted/viewer', ca: '/untrusted/ca' },
    GetService: name => { assert.ok(services[name]); return services[name]; },
    CreateSignal: () => ({ Fire: () => version++, Version: () => version }),
    AddPanel: spec => { panel = spec; },
    Disposing: { Connect: handler => { dispose = handler; } },
  });
  t.after(() => { panel.onClose({ sessionId }); dispose?.(); });
  let tree, last;
  const view = { Memo(key, revision, build) {
    if (revision !== last) tree = build();
    last = revision;
    return tree;
  } };
  const render = () => panel.render(view, { sessionId, directory: '/untrusted' });
  const nodes = node => [node, ...(node.children ?? []).filter(Boolean).flatMap(nodes)];
  const control = (kind, label) => nodes(render()).find(n => n.kind === kind && (!label || n.label === label));
  return {
    description: panel.description,
    route: id => { sessionId = id; routeChanged(); },
    result: value => { output = value; },
    visible: value => visibility(value),
    layout: (value, session = sessionId) => { panels.set(session, value); },
    open(result = success()) {
      if (!panels.has(sessionId)) panels.set(sessionId, 'visible');
      output = result;
      return panel.onFocus({ sessionId });
    },
    close: (session = sessionId) => { panels.delete(session); panel.onClose({ sessionId: session }); },
    calls, control, screen: () => JSON.stringify(render()),
    details: index => nodes(render()).filter(n => n.kind === 'button' && n.text === 'Details')[index].onPress(),
    tab: value => control('tabs').onChange({ value }),
    page: value => control('select', 'Page').onChange({ value }),
    choose(value, result) { output = result; return control('select', 'Workspace').onChange({ value }); },
  };
}

test('the plugin description shows the Desktop version while its name and ID stay stable', () => {
  const { version, name } = JSON.parse(readFileSync(new URL('package.json', desktop), 'utf8'));
  const lines = readFileSync(new URL('plugin.toml', desktop), 'utf8').split('\n');
  assert.equal(name, 'opencode-yap-desktop');
  assert.ok(lines.includes(`id = "${name}"`));
  assert.ok(lines.includes(`version = "${version}"`));
  assert.ok(lines.includes('name = "Yap"'));
  assert.ok(lines.some(line => line.startsWith(`description = "v${version} · `)));
});

test('only process capability; missing and relative local paths cannot launch', async t => {
  assert.match(readFileSync(new URL('plugin.toml', desktop), 'utf8'), /^capabilities = \["process"\]$/m);
  for (const config of [null, ...Object.keys(paths).map(key => ({ ...paths, [key]: './local' }))]) {
    const p = await host(t, config);
    assert.equal(p.control('button'), undefined);
    await p.open();
    assert.deepEqual(p.calls, []);
  }
});

test('workspace choices require distinct names, private file paths and absolute configuration', async t => {
  for (const workspaces of [[], [site, { ...game, workspace: site.workspace }],
    [site, { ...game, viewer: site.viewer }], [{ ...site, workspace: '../work' }],
    [{ ...site, viewer: 'relative' }], [{ ...site, ca: 'relative' }], [null]]) {
    const p = await host(t, { ...multi, workspaces });
    await p.open();
    assert.equal(p.control('button'), undefined);
    assert.deepEqual(p.calls, []);
  }
});

test('opening Yap loads once and starts live updates without controls or a refresh timestamp', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const streams = [];
  const p = await host(t, paths, streams);
  p.layout('selected');
  await p.open();
  assert.equal(p.calls.length, 0);
  p.layout('visible');
  const first = Promise.withResolvers();
  const loading = p.open(() => first.promise);
  assert.match(p.screen(), /Loading workspace/);
  assert.match(p.screen(), /Connecting/);
  await p.open();
  assert.equal(p.calls.length, 1);
  first.resolve(success());
  await loading;
  assert.match(p.screen(), /Test draft/);
  assert.equal(p.control('checkbox'), undefined);
  assert.equal(p.control('button'), undefined);
  assert.doesNotMatch(p.screen(), /Updated time-|Live updates|Refresh/);
  assert.equal(streams.length, 1);
  await streams[0].output('stdout', 'ready');
  assert.match(p.screen(), /Connected/);
  assert.match(p.screen(), /"text":"●","color":"status-success"/);
  streams[0].output('stdout', 'offline');
  assert.match(p.screen(), /Reconnecting/);
  assert.doesNotMatch(p.screen(), /Connected/);
  await streams[0].output('stdout', 'ready');
  assert.match(p.screen(), /Connected/);
  p.close();
  assert.equal(streams[0].killed, true);
  await p.open(new Error('offline'));
  assert.match(p.screen(), /Stale/);
  assert.match(p.screen(), /Offline/);
  await p.open();
  assert.doesNotMatch(p.screen(), /Stale/);
  assert.equal(streams.length, 2);
});

test('a tab focused before it becomes visible connects on first display and retries a dropped listener', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const streams = [];
  const p = await host(t, paths, streams);
  p.layout('selected');
  await p.open();
  t.mock.timers.tick(1000);
  assert.equal(p.calls.length, 0);
  p.layout('visible');
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.calls.length, 1);
  await streams[0].output('stdout', 'ready');
  streams[0].exit({ code: 1 });
  assert.match(p.screen(), /Reconnecting/);
  t.mock.timers.tick(29_000);
  assert.equal(streams.length, 1);
  t.mock.timers.tick(1000);
  await streams[1].output('stdout', 'ready');
  assert.match(p.screen(), /Connected/);
});

test('restored Yap tabs resume without focus and workspace selection works in an older session', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const streams = [];
  const p = await host(t, multi, streams);
  const first = success({ ...data, workspace: site.workspace });
  const second = success({ ...data, workspace: game.workspace, coordinator: 'Maker' });
  p.result(first);
  // Desktop can restore a selected panel at startup without sending onFocus.
  p.layout('visible');
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(streams.length, 1);
  await streams[0].output('stdout', 'ready');
  p.route('new-session');
  assert.equal(streams[0].killed, true);
  await p.open(first);
  await streams[1].output('stdout', 'ready');
  p.route('ses_other');
  await p.choose(game.workspace, second);
  assert.equal(streams[1].killed, true);
  assert.deepEqual(streams[2].spec.args, [paths.cli, 'listen', game.viewer]);
  await streams[2].output('stdout', 'ready');
  assert.match(p.screen(), /Connected/);
  assert.match(p.screen(), /Maker/);
  assert.doesNotMatch(p.screen(), /Lead/);
  p.close('new-session');
  assert.equal(streams[2].killed, undefined);
  p.route('another-session');
  assert.equal(streams[2].killed, true);
  p.layout('selected');
  t.mock.timers.tick(1000);
  assert.equal(streams.length, 3);
  p.layout('visible');
  t.mock.timers.tick(1000);
  assert.equal(streams.length, 4);
  await streams[3].output('stdout', 'ready');
  assert.match(p.screen(), /Connected/);
  assert.equal(p.description, undefined);
});

test('a silent startup is replaced, but an idle connected listener is left alone', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const streams = [];
  const p = await host(t, paths, streams);
  await p.open();
  t.mock.timers.tick(15_000);
  assert.equal(streams[0].killed, true);
  assert.equal(streams.length, 2);
  streams[0].output('stdout', 'rejected');
  streams[0].exit({ code: 2 });
  await streams[1].output('stdout', 'ready');
  t.mock.timers.tick(45_000);
  assert.equal(streams.length, 2);
  assert.match(p.screen(), /Connected/);
  p.close();
  const count = p.calls.length;
  t.mock.timers.tick(120_000);
  assert.equal(p.calls.length, count);
  assert.equal(streams.length, 2);
});

test('repeated silent listeners cannot postpone the fallback read', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const streams = [];
  const p = await host(t, paths, streams);
  await p.open();
  p.result(success({ ...data, coordinator: 'UpdatedLead' }));
  for (let i = 0; i < 4; i++) t.mock.timers.tick(15_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.calls.length, 2);
  assert.match(p.screen(), /UpdatedLead/);
  assert.equal(streams.filter(s => !s.killed).length, 1);
});

test('switching restores only the selected workspace’s data, cursors, tab and details', async t => {
  const p = await host(t, multi);
  const first = success({ ...data, workspace: site.workspace });
  const second = success({ ...data, workspace: game.workspace, coordinator: 'GameLead' });
  const selector = () => p.control('select', 'Workspace');
  assert.deepEqual(selector().options.map(o => o.value), [site.workspace, game.workspace]);
  assert.doesNotMatch(p.screen(), /private|\.yap|\.pem/);
  p.choose('/untrusted/path');
  assert.equal(selector().value, site.workspace);
  assert.equal(p.calls.length, 0);
  await p.open(first);
  assert.equal(p.calls[0].env.NODE_EXTRA_CA_CERTS, site.ca);
  p.tab('Work');
  await p.page('older');
  p.details(1);
  assert.match(p.screen(), /Test log/);
  p.tab('Activity');
  await p.page('older');
  const loading = p.choose(game.workspace, second);
  assert.equal(p.calls.length, 4);
  assert.equal(selector().value, game.workspace);
  assert.equal(p.control('tabs').value, 'Overview');
  for (const tab of ['Overview', 'Work', 'Activity']) {
    p.tab(tab);
    assert.doesNotMatch(p.screen(), /draft|Lead|QA|time-|Test log/);
  }
  await loading;
  assert.deepEqual(p.calls.at(-1).args, [paths.cli, 'overview', game.viewer]);
  assert.deepEqual(p.calls.at(-1).env, {});
  p.tab('Work');
  assert.doesNotMatch(p.screen(), /Test log/);
  await p.open(first);
  assert.match(p.screen(), /Workspace mismatch/);
  assert.doesNotMatch(p.screen(), /draft|Lead|QA|time-/);
  const returning = p.choose(site.workspace, first);
  assert.equal(p.calls.length, 6);
  assert.equal(p.control('tabs').value, 'Activity');
  assert.match(p.screen(), /Event #9/);
  assert.doesNotMatch(p.screen(), /mismatch|GameLead/);
  p.tab('Work');
  assert.match(p.screen(), /Test log/);
  await returning;
  assert.deepEqual(p.calls.at(-1).args, [paths.cli, 'overview', site.viewer, '--before', '7', '--activity-before', '9']);
  await p.choose(game.workspace, first);
  assert.doesNotMatch(p.screen(), /time-|GameLead|draft/);
  assert.match(p.screen(), /Workspace mismatch/);
});

test('late success, failure and revocation cannot affect another selection or a return visit', async t => {
  const p = await host(t, multi);
  const old = Promise.withResolvers();
  const pending = p.open(() => old.promise);
  const gameRequest = Promise.withResolvers();
  const loading = p.choose(game.workspace, () => gameRequest.promise);
  old.resolve(success({ ...data, workspace: site.workspace }));
  await pending;
  assert.equal(p.control('button'), undefined);
  assert.doesNotMatch(p.screen(), /Lead|mismatch/);
  const previousVisit = Promise.withResolvers();
  const late = p.choose(site.workspace, () => previousVisit.promise);
  const denied = Promise.withResolvers();
  const revoked = p.choose(game.workspace, () => denied.promise);
  await p.choose(site.workspace, success({ ...data, workspace: site.workspace, coordinator: 'Current' }));
  previousVisit.resolve(success({ ...data, workspace: site.workspace, coordinator: 'Previous' }));
  denied.resolve({ ok: false, code: 2 });
  gameRequest.reject(new Error('offline'));
  await Promise.all([loading, late, revoked]);
  assert.match(p.screen(), /Current/);
  assert.doesNotMatch(p.screen(), /Previous|rejected|Stale/);
});

test('one fallback runs only for a visible Yap tab, even across sessions and repeated focus', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const streams = [];
  const p = await host(t, multi, streams);
  const tick = async (ms = 60_000) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  await tick();
  assert.equal(p.calls.length, 0);
  const first = success({ ...data, workspace: site.workspace });
  await p.open(first);
  await p.open(first);
  assert.equal(streams.length, 1);
  await tick(59_999);
  assert.equal(p.calls.length, 2);
  await tick(1);
  assert.equal(p.calls.length, 3);
  for (const state of ['listed', 'selected']) {
    p.layout(state);
    await tick();
    assert.equal(streams[0].killed, true);
  }
  p.layout('visible');
  p.visible(false);
  await tick();
  assert.equal(p.calls.length, 3);
  p.visible(true);
  assert.equal(streams.length, 2);
  p.route('other');
  assert.equal(streams[1].killed, true);
  await tick();
  assert.equal(p.calls.length, 3);
  await p.open(first);
  assert.equal(streams.length, 3);
  p.close();
  assert.equal(streams[2].killed, true);
  p.route('ses_other');
  assert.equal(streams.length, 4);
  await p.choose(game.workspace, success({ ...data, workspace: game.workspace }));
  p.result(success({ ...data, workspace: game.workspace, coordinator: 'Maker' }));
  await tick();
  assert.deepEqual(p.calls.at(-1).args, [paths.cli, 'overview', game.viewer]);
  assert.match(p.screen(), /Maker/);
  p.close();
  assert.equal(streams.at(-1).killed, true);
  await tick();
  assert.equal(p.calls.length, 6);
});

test('live updates use one visible viewer, coalesce hints and isolate old streams and denials', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const streams = [];
  const p = await host(t, multi, streams);
  const first = success({ ...data, workspace: site.workspace, agents: [{ ...data.agents[0], presence: 'online' }] });
  await p.open(first);
  assert.match(p.screen(), /Connection: online/);
  assert.equal(streams.length, 1);
  const [one] = streams;
  assert.deepEqual(one.spec, { program: paths.node, args: [paths.cli, 'listen', paths.viewer],
    env: { NODE_EXTRA_CA_CERTS: paths.ca } });
  one.output('stderr', 'changed');
  one.output('stdout', 'arbitrary text');
  assert.equal(p.calls.length, 1);
  await one.output('stdout', 'ready\n');
  assert.match(p.screen(), /Connected/);
  const pending = Promise.withResolvers();
  p.result(() => pending.promise);
  const request = one.output('stdout', 'changed');
  one.output('stdout', 'changed');
  one.output('stdout', 'changed');
  p.result(first);
  pending.resolve(first);
  await request;
  assert.equal(p.calls.length, 4);
  p.visible(false);
  assert.equal(one.killed, true);
  p.visible(true);
  assert.equal(streams.length, 2);
  await p.choose(game.workspace, success({ ...data, workspace: game.workspace, coordinator: 'Maker' }));
  assert.equal(streams[1].killed, true);
  t.mock.timers.tick(1000);
  assert.deepEqual(streams[2].spec.args, [paths.cli, 'listen', game.viewer]);
  one.output('stdout', 'rejected');
  assert.match(p.screen(), /Maker/);
  streams[2].output('stdout', 'rejected');
  assert.doesNotMatch(p.screen(), /Maker|Test draft/);
  assert.match(p.screen(), /rejected viewer/);
  assert.equal(streams[2].killed, true);
  p.close();
});

test('timed reads respect page positions, busy state, stale data and viewer revocation', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const p = await host(t);
  const tick = async () => {
    t.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
  };
  await p.open();
  p.tab('Work');
  const pending = Promise.withResolvers();
  p.result(() => pending.promise);
  const loading = p.page('older');
  assert.equal(p.control('select', 'Page').disabled, true);
  await tick();
  assert.equal(p.calls.length, 2);
  pending.resolve(success());
  await loading;
  p.result(new Error('private'));
  await tick();
  assert.deepEqual(p.calls.at(-1).args.slice(-2), ['--before', '7']);
  assert.match(p.screen(), /Stale/);
  assert.doesNotMatch(p.screen(), /private/);
  p.result({ ok: false, code: 2 });
  await tick();
  assert.match(p.screen(), /rejected viewer/);
  assert.doesNotMatch(p.screen(), /draft|Lead|QA|time-/);
  p.result(success());
  await tick();
  assert.match(p.screen(), /Test draft/);
  assert.doesNotMatch(p.screen(), /rejected/);
  p.close();
});

test('late denial evicts only its original cached view, never a newer read', async t => {
  const p = await host(t, multi);
  const first = success({ ...data, workspace: site.workspace });
  const second = success({ ...data, workspace: game.workspace, coordinator: 'Maker' });
  await p.open(first);
  const denied = Promise.withResolvers();
  const pending = p.open(() => denied.promise);
  await p.choose(game.workspace, second);
  denied.resolve({ ok: false, code: 2 });
  await pending;
  assert.match(p.screen(), /Maker/);
  assert.doesNotMatch(p.screen(), /rejected/);
  const recovering = p.choose(site.workspace, first);
  assert.match(p.screen(), /rejected viewer/);
  assert.doesNotMatch(p.screen(), /draft|Lead|QA|time-/);
  await recovering;
  const older = Promise.withResolvers();
  const prior = p.open(() => older.promise);
  await p.choose(game.workspace, second);
  await p.choose(site.workspace, first);
  older.resolve({ ok: false, code: 2 });
  await prior;
  assert.match(p.screen(), /Lead/);
  assert.doesNotMatch(p.screen(), /rejected/);
});

test('event watch checks have independent health, duplicate warnings and scoped diagnostics', async t => {
  const p = await host(t);
  const agents = ['active', 'failed', 'delayed', 'unknown'].map((watch, i) => ({
    ...data.agents[0], alias: `QA${i}`, presence: 'online', watch, watchCheckedAt: i ? null : 87,
    watchDuplicate: !i,
  }));
  await p.open(success({ ...data, agents }));
  assert.match(p.screen(), /Active watches: 1\/4/);
  for (const a of agents) assert.ok(p.screen().includes(`Watch: ${a.watch}`));
  assert.match(p.screen(), /Last watch check: time-87/);
  assert.match(p.screen(), /Duplicate watch subscriptions/);
  await p.open(success({ ...data, agents: [{ ...agents[0], watch: 'private-error' }] }));
  assert.match(p.screen(), /invalid response/);
  assert.doesNotMatch(p.screen(), /private-error/);
});

test('fixed CLI arguments; native page selectors load immediately and show inert details', async t => {
  const p = await host(t);
  p.tab('Work');
  p.tab('Overview');
  assert.doesNotMatch(p.screen(), /Press Refresh/);
  assert.equal(p.calls.length, 0);
  await p.open();
  const args = [paths.cli, 'overview', paths.viewer];
  assert.deepEqual(p.calls, [{ program: paths.node, args, timeout: 15, env: { NODE_EXTRA_CA_CERTS: paths.ca } }]);
  for (const field of ['test/site', 'Lead', 'Watch: unknown', 'Away', 'Last contact: time-101',
    '2 pending', '4 unanswered', 'Test draft', 'Focus updated time-100']) {
    assert.ok(p.screen().includes(field), field);
  }
  p.tab('Work');
  assert.match(p.screen(), /New draft/);
  assert.equal(p.control('pill').tone, 'danger');
  assert.match(p.screen(), /Waiting on: Build/);
  assert.doesNotMatch(p.screen(), /Test log/);
  p.details(1);
  for (const field of ['#7 · Test draft', 'Version 2', 'time-102', 'Run checks', 'Build', 'Test log', work.link]) {
    assert.ok(p.screen().includes(field), field);
  }
  assert.doesNotMatch(p.screen(), /markdown|embed|"interactive":true/);
  await p.page('older');
  assert.deepEqual(p.calls[1].args, [...args, '--before', '7']);
  p.tab('Activity');
  assert.match(p.screen(), /By QA/);
  assert.match(p.screen(), /Event #9/);
  assert.equal(p.control('pill').text, 'Blocked');
  await p.page('older');
  assert.deepEqual(p.calls[2].args, [...args, '--before', '7', '--activity-before', '9']);
  await p.page('latest');
  assert.deepEqual(p.calls[3].args, [...args, '--before', '7']);
});

test('one request at a time; preserve stale data, clear rejected access and recover', async t => {
  const p = await host(t, { ...paths, ca: '' });
  const loading = p.open();
  assert.equal(p.control('button'), undefined);
  await p.open();
  await loading;
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.calls[0].env, {});
  p.tab('Work');
  await p.page('older');
  for (const failure of [{ ok: false, code: 1, stderr: 'private' }, { ok: true, stdout: 'private' },
    success({ ...data, nextBefore: '--private' }), new Error('private')]) {
    await p.open(failure);
    assert.match(p.screen(), /Stale/);
    assert.match(p.screen(), /Test draft/);
    assert.doesNotMatch(p.screen(), /private/);
  }
  await p.open({ ok: false, code: 2, stderr: 'private' });
  assert.match(p.screen(), /rejected viewer/);
  for (const tab of ['Overview', 'Activity', 'Work']) {
    p.tab(tab);
    assert.doesNotMatch(p.screen(), /test\/site|draft|Lead|QA|time-201|private/);
  }
  await p.open();
  assert.deepEqual(p.calls.at(-1).args, [paths.cli, 'overview', paths.viewer]);
  assert.match(p.screen(), /Test draft/);
  assert.doesNotMatch(p.screen(), /Stale|rejected/);
});

test('the panel uses the real CLI without member calls; mail survives outage and panel inactivity', async t => {
  const root = mkdtempSync(join(tmpdir(), 'yap-panel-cli-'));
  const db = new Mailbox(':memory:');
  const server = createBroker(db);
  t.after(() => { server.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const start = async port => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };
  const port = await start(0);
  const url = `http://127.0.0.1:${port}`;
  const workspace = 'work/site';
  const [lead, qa] = ['Lead', 'QA'].map(alias => db.issue({ workspace, alias, server: 'desk' }).token);
  db.setCoordinator({ workspace, alias: 'Lead' });
  db.call(lead, 'status', { state: 'available', emoji: '🧪', focus: 'Running tests', detail: 'member-only' });
  db.call(lead, 'send', { to: 'QA', text: 'private-text', key: 'a',
    work: { action: 'assign', title: 'Inspect a draft', next: 'Run checks' } });
  const viewer = join(root, 'view.yap');
  const address = { workspace, device: 'desk' };
  issueViewerFile(db, address, { out: viewer, url });
  const personal = join(root, 'personal.yap');
  issueViewerFile(db, { workspace: game.workspace, device: 'desk' }, { out: personal, url });
  db.issue({ workspace: game.workspace, alias: 'Player', server: 'desk' });
  const p = await host(t, {
    node: process.execPath, cli: join(import.meta.dirname, '../bin/yap.mjs'),
    workspaces: [{ workspace, viewer }, { workspace: game.workspace, viewer: personal }],
  });
  const run = async ({ program, args }) => {
    try {
      const { stdout } = await promisify(execFile)(program, args, { env: { HOME: root }, timeout: 5000 });
      return { ok: true, code: 0, stdout };
    } catch (error) { return { ok: false, code: error.code }; }
  };
  const requests = [];
  server.on('request', req => requests.push(req.url));
  await p.open(run);
  assert.match(p.screen(), /1 pending/);
  assert.match(p.screen(), /🧪 Running tests/);
  assert.doesNotMatch(p.screen(), /member-only/);
  p.tab('Work');
  assert.match(p.screen(), /Inspect a draft/);
  assert.doesNotMatch(p.screen(), /private-text/);
  await new Promise(resolve => server.close(resolve));
  await p.open(run);
  assert.match(p.screen(), /Stale/);
  await start(port);
  await p.open(run);
  assert.doesNotMatch(p.screen(), /Stale/);
  db.revokeViewer(address);
  await p.open(run);
  assert.doesNotMatch(p.screen(), /Inspect a draft/);
  assert.match(p.screen(), /rejected viewer/);
  await p.choose(game.workspace, run);
  assert.match(p.screen(), /Player/);
  assert.doesNotMatch(p.screen(), /Inspect a draft|Lead|QA|rejected/);
  assert.deepEqual(requests, Array(4).fill('/v1/overview'));
  assert.equal(db.call(lead, 'who').agents.find(a => a.alias === 'QA').seenAt, null);
  db.call(lead, 'send', { to: 'QA', text: 'Later' });
  assert.deepEqual(db.call(qa, 'inbox').messages.map(m => m.text), ['private-text', 'Later']);
});

test('overview separates operator decisions, paused conversations and overdue work from delivery totals', async t => {
  const p = await host(t);
  const review = { ...work, id: 22, state: 'awaiting_human_review', title: 'Illustration' };
  const late = { ...work, expectedAt: 42, checkInBy: 31, delayReason: 'Waiting for test results',
    dependsOn: [3], waitingFor: [{ id: 3, assignee: 'Peer', state: 'cancelled' }] };
  await p.open(success({ ...data, work: [late], attention: [review, late],
    delivery: { checks: 10, quiet: 9, wakes: 1, batched: 2, duplicates: 3, deferrals: 4,
      paused: [{ alias: 'QA', count: 1, untilAt: 201 }] } }));
  for (const field of ['Needs your attention', 'Technically verified', 'Illustration', 'Overdue', 'time-201',
    '10 checks', '9 quiet', '1 confirmed wakes', '4 deferred']) assert.ok(p.screen().includes(field), field);
  p.tab('Work');
  for (const field of ['Waiting for test results', 'Check-in overdue', '#3 · Peer', 'cancelled']) {
    assert.ok(p.screen().includes(field), field);
  }
});
