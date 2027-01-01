// Isolated OpenCode servers with a real scheduler and a local fixed-response HTTP
// fixture. No Desktop, external model, user configuration or live automation.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBroker } from '../src/gateway.mjs';
import { Mailbox } from '../src/mailbox.mjs';
import { previousAction } from '../src/previous-watch.mjs';
import { Bindings } from '../src/bindings.mjs';

process.umask(0o077);
const root = mkdtempSync(join(tmpdir(), 'yap-opencode-'));
const binary = process.env.OPENCODE_BIN || 'opencode';
const cli = join(import.meta.dirname, '../bin/yap.mjs');
const work = 'work/demo';
const stop = [];
let clockOffset = 0;
const box = new Mailbox(':memory:', { now: () => Date.now() + clockOffset });
const broker = createBroker(box);
const calls = [];
let setupCode, migrationResult;
const responder = createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages } = JSON.parse(body);
  const latest = messages.findLast(m => m.role === 'user');
  const setup = JSON.stringify(latest?.content).includes('Set up live fixture');
  if (setup && messages.at(-1).role === 'tool') migrationResult = JSON.stringify(messages.at(-1).content).slice(0, 350);
  const code = setup && setupCode;
  if (code) setupCode = undefined;
  if (!setup) calls.push(JSON.stringify(latest?.content ?? ''));
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const reply = code ? { tool_calls: [{ index: 0, type: 'function', id: 'call_setup',
    function: { name: 'execute', arguments: JSON.stringify({ code }) } }] } : { content: 'Recorded.' };
  for (const delta of [{ role: 'assistant' }, reply, {}]) {
    const finish_reason = Object.keys(delta).length ? null : code ? 'tool_calls' : 'stop';
    res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function start(alias, workspace = work, previous) {
  const host = `${workspace.split('/')[0]}-${alias}`;
  const home = join(root, host);
  const directory = join(home, 'project');
  const data = join(home, 'yap');
  mkdirSync(directory, { recursive: true });
  const yap = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], {
    env: { HOME: home, YAP_HOME: data }, encoding: 'utf8',
  }));
  const config = {
    ...yap('config'), update: 'disable', model: 'fixture/fixed',
    providers: {
      fixture: {
        name: 'Fixture', package: 'aisdk:@ai-sdk/openai-compatible',
        settings: { apiKey: 'fixture', baseURL: `${modelURL}/v1` },
        models: { fixed: {
          name: 'Fixed', capabilities: { tools: true, input: ['text'], output: ['text'] },
          cost: { input: 0, output: 0 }, limit: { context: 100000, output: 1000 },
        } },
      },
    },
  };
  writeFileSync(join(directory, 'opencode.json'), JSON.stringify(config));
  writeFileSync(join(home, 'models.json'), '{}');
  const password = randomBytes(32).toString('hex');
  const child = spawn(binary, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: directory, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: home,
      XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
      XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'),
      OPENCODE_TEST_HOME: home, OPENCODE_DB: join(home, 'test.db'),
      OPENCODE_CONFIG_DIR: join(home, 'opencode'), OPENCODE_CONFIG_CONTENT: '{}',
      OPENCODE_DISABLE_MODELS_FETCH: 'true', OPENCODE_DISABLE_FILEWATCHER: 'true',
      OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_MODELS_PATH: join(home, 'models.json'),
      OPENCODE_PASSWORD: password,
      ...(process.env.YAP_TEST_API ? { OPENCODE_FLAGS: 'opencode_api' } : {}),
    },
  });
  const exit = once(child, 'close');
  async function close() {
    if (child.exitCode != null || child.signalCode != null) return;
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await exit; } finally { clearTimeout(force); }
  }
  stop.push(close);
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('OpenCode did not start in time. Check OPENCODE_BIN.')), 30000);
    const read = (chunk) => {
      const match = String(chunk).match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/i);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    exit.then(() => { clearTimeout(timer); reject(new Error('OpenCode closed before starting.')); },
      (err) => { clearTimeout(timer); reject(err); });
  });

  async function api(path, body, method = body ? 'POST' : 'GET') {
    const res = await fetch(`${origin}/api/${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {
        'content-type': 'application/json', 'x-opencode-directory': directory,
        authorization: `Basic ${Buffer.from('opencode:' + password).toString('base64')}`,
      },
      body: body && JSON.stringify(body),
    });
    if (res.status === 204) return;
    const result = await res.json();
    if (!res.ok) throw new Error(`${path}: ${res.status} ${result.message ?? result._tag ?? ''}`);
    return result.data ?? result;
  }
  const { version } = await api('info');
  const sessionID = previous?.sessionID ?? (await api('session', {
    title: `Yap fixture ${alias}`, location: { directory }, model: { providerID: 'fixture', id: 'fixed' },
    permissions: ['execute', 'automation_list', 'automation_update', 'automation', 'yap_who', 'yap_send', 'yap_inbox', 'yap_thread', 'yap_status']
      .map(action => ({ action, resource: '*', effect: 'allow' })),
  })).id;
  if (!previous) {
    const routes = new Bindings(data);
    try {
      await routes.bind(sessionID, box.issue({ workspace, alias, server: host }), brokerURL);
    } finally { routes.close(); }
  }

  const prefix = 'experimental/automation';
  const watchID = previous?.watchID ?? (await api(prefix, { sessionID, ...yap('watch', sessionID, '--every', '5 minutes') })).id;
  async function fire(id) {
    const ran = await api(`${prefix}/${id}/run`, {});
    assert.equal(ran.lastOutcome, 'fired', ran.lastOutput ?? 'No run result');
    return ran;
  }
  // Run individual MCP operations without taking a model turn.
  async function run(code, args) {
    const action = { type: 'code', code: `return {state: await tools.yap.${code}}`, args };
    const task = await api(prefix, {
      name: 'Yap fixture', sessionID, trigger: { type: 'at', at: 'in 1 hour' }, timeout: '15 seconds', action,
    });
    try { return (await fire(task.id)).state; }
    finally { await api(`${prefix}/${task.id}`, undefined, 'DELETE'); }
  }

  // Run the same recurring watch each time. OpenCode persists the cursor and
  // delivers the actual synthetic prompt to this session's local test provider.
  async function tick(expected = null, scheduled = false) {
    const before = calls.length;
    const path = `${prefix}/${watchID}`;
    if (scheduled) {
      // Exercise the actual timer at OpenCode's shortest code interval, then
      // restore the normal cadence for deterministic manual runs.
      await api(path, { trigger: { type: 'every', every: '15 seconds' } }, 'PATCH');
      await once(responder, 'request', { signal: AbortSignal.timeout(30000) });
    } else {
      await fire(watchID);
    }
    await api(`experimental/session/${sessionID}/wait`, {});
    const ran = await api(path);
    assert.equal(ran.lastOutcome, 'fired');
    if (scheduled) await api(path, { trigger: { type: 'every', every: '5 minutes' } }, 'PATCH');
    const notices = await api(`session/${sessionID}/message?type=synthetic`);
    assert.equal(calls.length, before + Number(expected !== null), `Unexpected provider calls for ${host}`);
    if (expected !== null) {
      assert.ok(calls.at(-1).includes(`Yap inbox IDs: ${expected}`));
      assert.ok(!calls.at(-1).includes('private-text'));
    }
    assert.equal((await api(`session/${sessionID}/inbox`)).length, 0);
    assert.equal((await api(`session/${sessionID}/message?type=assistant`)).length, notices.length);
    return ran;
  }
  const identity = await run('who({})');
  assert.equal(identity.self, alias);
  assert.equal(identity.workspace, workspace);
  console.log(`OpenCode ${version}: ${workspace}/${alias} ${previous ? 'resumed' : 'bound'} via stdio`);
  async function live() {
    // OpenCode accepts event triggers only from a local session's tool call.
    // Have the isolated fixture issue the update, preserving the existing cursor.
    const path = `${prefix}/${watchID}`;
    const { trigger, action } = yap('watch', sessionID);
    const saved = { ...action, code: previousAction };
    const before = await api(path);
    setupCode = `return await tools.automation.update(${JSON.stringify({ id: watchID, trigger, action: saved, state: { ...before.state, threads: [] } })})`;
    await api(`session/${sessionID}/prompt`, { text: 'Set up live fixture' });
    await api(`experimental/session/${sessionID}/wait`, {});
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const active = await api(path);
      if (active.runCount > before.runCount && !active.running) {
        assert.equal(active.lastOutcome, 'fired');
        assert.deepEqual(active.state, { ...before.state, threads: [] });
        setupCode = execFileSync(process.execPath, [cli, 'migrate-watch', sessionID], {
          env: { HOME: home, YAP_HOME: data }, encoding: 'utf8',
        });
        await api(`session/${sessionID}/prompt`, { text: 'Set up live fixture migration' });
        await api(`experimental/session/${sessionID}/wait`, {});
        const upgraded = await api(path);
        assert.ok(upgraded.action.code === action.code, `Watch migration failed: ${migrationResult}`);
        for (const key of ['id', 'sessionID', 'trigger', 'state', 'expires']) assert.deepEqual(upgraded[key], active[key]);
        console.log('Verified live catalog and migrated a saved action in place.');
        return async expected => {
          await api(`experimental/session/${sessionID}/wait`, {});
          const result = await api(path);
          assert.equal(result.state.after, expected);
          assert.ok(result.runCount > upgraded.runCount);
        };
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const failed = await api(path);
    throw new Error(`Live watch did not reconcile on subscribe: ${JSON.stringify([before.runCount, failed.runCount,
      failed.lastOutcome, failed.lastOutput, migrationResult])}`);
  }
  async function duplicateCheck() {
    // A second copy can check first at reconciliation, after the short retry
    // lease has elapsed but before the original sends its saved confirmation.
    const task = await api(prefix, { sessionID, ...yap('watch', sessionID, '--every', '5 minutes') });
    try {
      clockOffset += 300_000;
      const before = calls.length;
      await fire(task.id);
      await api(`experimental/session/${sessionID}/wait`, {});
      assert.equal(calls.length, before, 'Duplicate watch must leave the original reservation intact');
    } finally { await api(`${prefix}/${task.id}`, undefined, 'DELETE'); }
  }
  return { run, tick, sessionID, watchID, close, live, duplicateCheck };
}

let modelURL, brokerURL;
try {
  [modelURL, brokerURL] = await Promise.all([listen(responder), listen(broker)]);
  const lead = await start('Lead');
  const qa = await start('QA');
  const personal = await start('QA', 'personal/demo');
  await qa.tick();
  const q = await lead.run('send({to:"QA",kind:"question",key:"fixture",text:"Ready? private-text"})');
  const first = await qa.tick(q.id, true);
  assert.equal(first.state.after, q.id);
  await qa.duplicateCheck();
  await qa.tick();
  await personal.tick();
  assert.deepEqual((await personal.run('inbox({})')).messages, []);
  const mail = await qa.run('inbox({})');
  assert.equal(mail.messages.length, 1);
  assert.equal(mail.messages[0].id, q.id);
  assert.equal(mail.messages[0].from, 'Lead');
  const answer = await qa.run('send({to:"Lead",kind:"answer",key:"result",replyTo:input.args.id,text:"Yes"})', q);
  const thread = await lead.run('thread({id:input.args.id})', answer);
  assert.deepEqual(thread.messages.map(m => m.text), ['Ready? private-text', 'Yes']);
  await lead.tick(answer.id);
  assert.equal((await lead.run('inbox({ackIds:[input.args.id]})', answer)).ackThrough, answer.id);

  await qa.close();
  await lead.run('send({to:"QA",text:"For later"})');
  const b = await lead.run('send({to:"QA",kind:"blocker",text:"private-text"})');
  const c = await lead.run('send({to:"QA",kind:"question",text:"private-text"})');
  const back = await start('QA', work, qa);
  const resumed = await back.tick(`${b.id}, ${c.id}`);
  assert.equal(resumed.runCount, 4);
  assert.equal(resumed.state.after, c.id);
  assert.ok(resumed.state.batch);
  await back.tick();
  box.setCoordinator({ workspace: work, alias: 'Lead' });
  const assigned = await lead.run('send(input.args)', {
    to: 'QA', key: 'assign', text: 'private-text assignment',
    work: { action: 'assign', title: 'private-text title', next: 'private-text next' },
  });
  assert.equal(assigned.work.state, 'assigned');
  const { id } = assigned.work;
  assert.equal((await back.tick(assigned.id)).state.after, assigned.id);
  await back.tick();
  assert.deepEqual((await back.run('inbox({})')).messages.at(-1).work, assigned.work);
  const progress = await back.run('send(input.args)', {
    to: 'Lead', key: 'progress', text: 'private-text progress',
    work: { action: 'update', id, version: 1, state: 'in_progress', next: 'private-text check' },
  });
  assert.equal(progress.work.state, 'in_progress');
  await lead.tick();
  const beforeReads = calls.length;
  await back.run('status(input.args)', { state: 'available', emoji: '🧪', focus: 'Running tests' });
  for (let i = 0; i < 2; i++) {
    const board = await lead.run('who({work:{}})');
    assert.equal(board.coordinator, 'Lead');
    assert.equal(board.agents.find(a => a.alias === 'QA').focus, '🧪 Running tests');
    assert.deepEqual(board.work, [progress.work]);
  }
  await back.tick();
  assert.equal(calls.length, beforeReads);
  const ready = await back.run('send(input.args)', {
    to: 'Lead', key: 'ready', text: 'private-text ready',
    work: {
      action: 'update', id, version: 2, state: 'ready_for_review',
      next: 'private-text review', evidence: 'private-text evidence',
    },
  });
  assert.equal((await lead.tick(ready.id)).state.after, ready.id);
  await lead.tick();
  const board = await lead.run('who({work:{}})');
  assert.deepEqual(board.work, [ready.work]);
  assert.equal(board.work[0].evidence, 'private-text evidence');
  const other = await personal.run('who({work:{}})');
  assert.deepEqual(other.work, []);
  assert.doesNotMatch(JSON.stringify(other), /private-text/);
  await personal.tick();
  const verified = await lead.run('send(input.args)', {
    to: 'QA', key: 'verify', text: 'private-text verified', work: { action: 'verify', id, version: 3 },
  });
  assert.equal(verified.work.state, 'verified');
  assert.deepEqual((await back.run('inbox({})')).messages.at(-1).work, verified.work);
  await back.tick();

  assert.equal(board.agents.find(a => a.alias === 'QA').presence, 'online');
  const checkPush = await personal.live();
  assert.equal(calls.length, 5);
  const notice = once(responder, 'request', { signal: AbortSignal.timeout(8000) });
  const local = box.issue({ workspace: 'personal/demo', alias: 'Other', server: 'local' });
  box.setCoordinator({ workspace: 'personal/demo', alias: 'Other' });
  const firstPush = box.call(local.token, 'send', { to: 'QA', kind: 'question', text: 'private-text live' });
  const pushed = box.call(local.token, 'send', { to: 'QA', kind: 'blocker', text: 'private-text live' });
  await notice;
  await checkPush(pushed.id);
  assert.ok(calls.at(-1).includes(`Yap inbox IDs: ${firstPush.id}, ${pushed.id}`));
  const watched = box.call(local.token, 'who', { work: {} }).agents.find(a => a.alias === 'QA');
  assert.equal(watched.watch, 'active');
  assert.equal(watched.watchDuplicate, false);
  assert.ok(!calls.at(-1).includes('private-text'));

  await back.run('status({state:"stopped"})');
  await lead.run('send({to:"QA",kind:"blocker",text:"Stay asleep"})');
  // Making a specialist available again cannot revive the previous mission.
  await back.run('status({state:"available"})');
  assert.equal((await back.tick()).status, 'done');
  assert.equal((await back.run('inbox({})')).messages.at(-1).text, 'Stay asleep');
  box.revoke({ workspace: work, alias: 'Lead' });
  assert.equal((await lead.tick()).status, 'done');
  assert.equal(calls.length, 6);
  console.log('Passed: timer, live push, presence, isolation, reply, quiet repeats, offline recovery, batching, work handoff, quiet reads, stop and revoke.');
  console.log('Exactly 6 IDs-only notices reached a local fixed-response fixture. No real model was used.');
} finally {
  await Promise.allSettled(stop.map(close => close()));
  for (const server of [broker, responder]) { server.close(); server.closeAllConnections(); }
  box.close();
  rmSync(root, { recursive: true, force: true });
}
