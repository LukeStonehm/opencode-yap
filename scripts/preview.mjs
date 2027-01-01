// Opt-in Desktop demo: no real bindings, live broker, watches or saved mail.
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createBroker } from '../src/gateway.mjs';
import { Mailbox } from '../src/mailbox.mjs';
import { issueViewerFile, overview } from '../src/viewer.mjs';

process.umask(0o077);
const root = resolve(import.meta.dirname, '..');
const plugins = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode', 'plugins');
const target = join(plugins, 'opencode-yap-preview');
const box = new Mailbox(':memory:');
const broker = createBroker(box);
const privateDir = mkdtempSync(join(tmpdir(), 'yap-preview-'));
const installed = new Map();
let created = false;

function sample(workspace, alias, tester, title, next) {
  const add = name => box.issue({ workspace, alias: name, server: 'demo' }).token;
  const lead = add(alias);
  const qa = add(tester);
  box.setCoordinator({ workspace, alias });
  box.call(lead, 'status', { state: 'available', emoji: '👀', focus: 'Review submissions' });
  box.call(qa, 'status', { state: 'busy', emoji: '🧪', focus: title });
  box.recordWatch(lead, { outcome: 'checked', duplicate: false });
  box.recordWatch(qa, { outcome: 'failed', duplicate: false });
  const send = (token, to, key, work) => box.call(token, 'send', { to, key, text: 'Preview only', work }).work;
  let item = send(lead, tester, 'start', { action: 'assign', title, next });
  return {
    update(state, next, fields = {}) {
      const { id, version } = item;
      item = send(qa, alias, `update:${version}`, { action: 'update', id, version, state, next, ...fields });
    },
    verify() {
      item = send(lead, tester, 'verify', { action: 'verify', id: item.id, version: item.version });
    },
    ask() {
      box.call(qa, 'send', { to: alias, kind: 'question', text: 'Which test account can I use?' });
    },
  };
}

function install(workspaces) {
  mkdirSync(plugins, { recursive: true });
  mkdirSync(target); // Never replace an existing plugin.
  created = true;
  const source = name => readFileSync(join(root, 'desktop', name), 'utf8');
  function save(name, content) {
    const path = join(target, name);
    writeFileSync(path, content, { flag: 'wx' });
    installed.set(path, content);
  }
  const config = { node: process.execPath, cli: join(root, 'bin', 'yap.mjs'), workspaces };
  const pkg = JSON.parse(source('package.json'));
  pkg.name = 'opencode-yap-preview';
  save('config.ts', `export default ${JSON.stringify(config, null, 2)};\n`);
  save('init.ts', source('init.ts').replace("title: 'Yap'", "title: 'Yap Preview'"));
  save('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  save('plugin.toml', source('plugin.toml').replace('opencode-yap-desktop', pkg.name)
    .replace('name = "Yap"', 'name = "Yap Preview"'));
  return pkg.version;
}

try {
  broker.listen(0, '127.0.0.1');
  await once(broker, 'listening');
  const url = `http://127.0.0.1:${broker.address().port}`;
  const site = sample('work/site', 'Lead', 'QA', 'Check draft persistence', 'Reopen a saved draft');
  site.update('blocked', 'Sign in and reopen the draft', { waitingOn: 'Test account approval' });
  site.ask();
  const game = sample('personal/game', 'Maker', 'Playtest', 'Check gamepad controls', 'Test a controller');
  game.update('ready_for_review', 'Review the run', { evidence: 'All 8 sample checks passed' });
  game.verify();

  const workspaces = [];
  for (const workspace of ['work/site', 'personal/game']) {
    const viewer = join(privateDir, `${workspace.split('/')[0]}.yap`);
    issueViewerFile(box, { workspace, device: 'preview' }, { out: viewer, url });
    const report = await overview(viewer, {});
    console.log(`${report.workspace}: ${report.work[0].title} — ${report.work[0].state}`);
    workspaces.push({ workspace, viewer });
  }
  const version = install(workspaces);
  console.log('Settings → Extensions → Plugins → Yap Preview → … → Reload. Approve process access if prompted.');
  console.log(`Check for v${version} in the plugin description. Session side panel → + → Yap Preview.`);
  console.log('Press Enter here to advance the work demo. Ctrl+C stops the preview and removes its plugin.');
  const input = createInterface({ input: process.stdin });
  let step = 0;
  input.on('line', () => {
    if (step === 0) {
      site.update('ready_for_review', 'Review the result', { evidence: 'Sample draft reopened after sign-in' });
    } else if (step === 1) {
      site.verify();
    } else {
      console.log('Demo complete. Press Ctrl+C to exit.');
      return;
    }
    console.log(++step === 1 ? 'work/site: Ready for review.' : 'work/site: Verified.');
  });
  await new Promise(done => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, done);
    input.once('SIGINT', done);
    input.once('close', done);
  });
  input.close();
} catch (error) {
  console.error(error.code === 'EEXIST' ? `Already exists: ${target}. Stop the other preview first.`
    : `Could not start Yap Preview (${error.code ?? 'setup error'}). Check Node 24+ and your plugin directory.`);
  process.exitCode = 1;
} finally {
  broker.close();
  broker.closeAllConnections();
  box.close();
  rmSync(privateDir, { recursive: true, force: true });
  for (const [path, content] of installed) {
    try { if (readFileSync(path, 'utf8') === content) rmSync(path); } catch { /* Leave user changes alone. */ }
  }
  if (created) {
    try { rmdirSync(target); } catch { console.warn(`Check remaining preview files in ${target}.`); }
  }
}
