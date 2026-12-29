import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const bin = join(import.meta.dirname, '../bin/yap.mjs');
const timeout = 5_000;
const work = 'work/app';
const personal = 'personal/game';

async function lab(t) {
  const dir = mkdtempSync(join(tmpdir(), 'yap-e2e-'));
  const env = host => ({ HOME: dir, YAP_HOME: join(dir, host) });
  const clients = [];
  let broker, closed;
  t.after(async () => {
    try {
      await Promise.allSettled(clients.map(client => client.close()));
      broker?.kill('SIGKILL');
      await closed;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startBroker(port = '0') {
    broker = spawn(process.execPath, [bin, 'serve', '--port', port], {
      env: env('Mini'), stdio: ['ignore', 'pipe', 'ignore'],
    });
    closed = once(broker, 'close');
    const lines = createInterface({ input: broker.stdout });
    const [line] = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(timeout) }), closed]);
    assert.equal(typeof line, 'string', 'broker exited before announcing its URL');
    const { url } = JSON.parse(line);
    assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    return url;
  }
  const url = await startBroker();

  async function outage(during) {
    broker.kill('SIGTERM');
    assert.deepEqual(await closed, [0, null]);
    await during();
    assert.equal(await startBroker(new URL(url).port), url);
  }

  function cli(host, ...args) {
    // Keep invite contents and command output out of test reports, even on failure.
    const { status } = spawnSync(process.execPath, [bin, ...args], {
      env: env(host), stdio: 'ignore', timeout, killSignal: 'SIGKILL',
    });
    assert.notEqual(status, null, `${host} ${args[0]} did not exit normally`);
    return status;
  }

  let serial = 0;
  function grant(workspace, alias, host, ...flags) {
    const invite = join(dir, `invite-${++serial}.json`);
    assert.equal(cli('Mini', 'grant', workspace, alias, '--server', host, '--out', invite, ...flags), 0);
    return invite;
  }

  function bind(host, id, invite, ...flags) {
    assert.equal(cli(host, 'bind', id, invite, '--url', url, ...flags), 0);
  }

  function watch(host, sessionID) {
    return JSON.parse(execFileSync(process.execPath, [bin, 'watch', sessionID], {
      encoding: 'utf8', env: env(host), timeout,
    }));
  }

  async function connect(host) {
    const client = new Client({ name: 'yap-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [bin, 'mcp'], env: env(host), stderr: 'ignore',
    }), { timeout });
    return sessionID => {
      const request = (name, args = {}) => client.callTool({
        name, arguments: args, _meta: sessionID && { 'ai.opencode/sessionID': sessionID },
      }, undefined, { timeout });
      return {
        async call(name, args) {
          const result = await request(name, args);
          assert.ok(!result.isError && result.structuredContent, `${host} ${sessionID} ${name} failed`);
          return result.structuredContent;
        },
        async denied(name, args) {
          assert.equal((await request(name, args)).isError, true, `${host} ${sessionID} ${name} should fail`);
        },
      };
    };
  }

  return { cli, grant, bind, connect, url, outage, watch };
}

test('seven quiet watches: 672 real MCP checks over eight simulated hours, zero wake requests', { timeout: 60_000 }, async t => {
  const { grant, bind, connect, watch } = await lab(t);
  const hosts = ['Desk', 'Build', 'Laptop'];
  const clients = await Promise.all(hosts.map(connect));
  const AsyncFunction = (async () => {}).constructor;
  let checks = 0;
  const sessions = Array.from({ length: 7 }, (_, i) => {
    const host = hosts[i % hosts.length];
    const id = `ses_watch_${i}`;
    bind(host, id, grant(work, `Member${i}`, host));
    const client = clients[i % hosts.length](id);
    const { action, state, trigger, expires } = watch(host, id);
    assert.equal(trigger.every, '5 minutes');
    assert.equal(expires, 'in 8 hours');
    const run = new AsyncFunction('input', 'tools', action.code);
    const input = { args: action.args, state, runs: 0 };
    const inbox = async args => {
      const page = await client.call('inbox', args);
      assert.equal(args.summary, true);
      assert.equal(args.ackThrough, undefined);
      checks++;
      return page;
    };
    return { client, async tick(now) {
      const result = await run({ ...input, now }, { yap: { inbox } });
      assert.equal(result?.send, undefined);
      assert.equal(result?.done, undefined);
      if (result?.state) input.state = result.state;
      input.runs++;
    } };
  });
  const note = await sessions[0].client.call('send', { to: 'Member1', text: 'For later' });
  const start = Date.now();
  for (let i = 0; i < 96; i++) {
    await Promise.all(sessions.map(s => s.tick(start + i * 5 * 60_000)));
  }
  assert.equal(checks, 672);
  assert.deepEqual((await sessions[1].client.call('inbox')).messages.map(m => m.id), [note.id]);
});

test('running adapters recover after broker downtime without losing or duplicating mail', { timeout: 30_000 }, async t => {
  const { grant, bind, connect, outage } = await lab(t);
  bind('Mini', 'ses_a', grant(work, 'Lead', 'Mini'));
  bind('EOS', 'ses_b', grant(work, 'Builder', 'EOS'));
  const lead = (await connect('Mini'))('ses_a');
  const builder = (await connect('EOS'))('ses_b');
  const first = { to: 'Builder', text: 'Already sent', key: 'job:1' };
  const pending = { to: 'Builder', text: 'Try again later', key: 'job:2' };
  const receipt = await lead.call('send', first);
  await outage(async () => {
    await builder.denied('inbox');
    await lead.denied('send', pending);
  });
  assert.deepEqual(await lead.call('send', first), { ...receipt, duplicate: true });
  const retried = await lead.call('send', pending);
  assert.equal(retried.duplicate, false);
  assert.deepEqual((await builder.call('inbox')).messages.map(m => m.id), [receipt.id, retried.id]);
});

test('session routing, offline delivery and private question threads across hosts', { timeout: 60_000 }, async t => {
  const { grant, bind, connect } = await lab(t);
  bind('Mini', 'ses_work', grant(work, 'Lead', 'Mini'));
  bind('Mini', 'ses_personal', grant(personal, 'Lead', 'Mini'));
  const offline = grant(work, 'Builder', 'EOS');
  bind('Laptop', 'ses_personal', grant(personal, 'Builder', 'Laptop'));
  bind('Laptop', 'ses_review', grant(work, 'Reviewer', 'Laptop'));

  // Both sessions share one stdio process. The same ID on another host has a different binding.
  const mini = await connect('Mini');
  const laptop = await connect('Laptop');
  const lead = mini('ses_work');
  const other = mini('ses_personal');
  const builder = laptop('ses_personal');
  const reviewer = laptop('ses_review');
  assert.equal((await lead.call('who')).workspace, work);
  const roster = await other.call('who');
  assert.equal(roster.workspace, personal);
  assert.ok(!roster.agents.some(a => a.alias === 'Reviewer'));
  assert.equal((await builder.call('who')).self, 'Builder');
  assert.equal((await reviewer.call('who')).self, 'Reviewer');
  await mini().denied('who');
  await mini('ses_review').denied('who');
  await other.denied('send', { to: 'Reviewer', text: 'Wrong workspace' });

  const question = { to: 'Builder', kind: 'question', text: 'Ready?', key: 'check' };
  const { id, threadId } = await lead.call('send', question);
  assert.equal(threadId, id);
  const game = await other.call('send', { ...question, text: 'Play?' });
  assert.deepEqual((await builder.call('inbox')).messages.map(m => m.text), ['Play?']);
  for (const outsider of [reviewer, builder]) {
    await outsider.denied('thread', { id });
    await outsider.denied('send', { to: 'Lead', kind: 'answer', replyTo: id, text: 'Intrusion' });
    await outsider.denied('inbox', { ackThrough: id });
  }

  // EOS has never connected, or even bound its session, until now.
  bind('EOS', 'ses_build', offline);
  const eos = await connect('EOS');
  const recipient = eos('ses_build');
  const summary = await recipient.call('inbox', { summary: true });
  assert.deepEqual(summary.messages.map(m => m.id), [id]);
  assert.ok(!('text' in summary.messages[0]));
  const inbox = await recipient.call('inbox');
  assert.deepEqual(inbox.messages.map(m => [m.id, m.from, m.fromServer, m.text]), [
    [id, 'Lead', 'Mini', 'Ready?'],
  ]);
  await recipient.denied('thread', { id: game.id });

  const answer = { to: 'Lead', kind: 'answer', replyTo: id, text: 'Yes', key: 'reply' };
  const sent = await recipient.call('send', answer);
  assert.equal(sent.threadId, id);
  assert.equal(sent.duplicate, false);
  assert.deepEqual(await recipient.call('send', answer), { ...sent, duplicate: true });
  await recipient.denied('send', { ...answer, key: 'again', text: 'No' });
  const replies = await lead.call('inbox');
  assert.deepEqual(replies.messages.map(m => [m.id, m.replyTo, m.text]), [[sent.id, id, 'Yes']]);
  assert.deepEqual((await other.call('inbox')).messages, []);
  assert.deepEqual((await recipient.call('inbox', { ackThrough: id })).messages, []);
  const thread = await recipient.call('thread', { id: sent.id });
  assert.deepEqual(thread.messages.map(m => m.id), [id, sent.id]);
  assert.deepEqual((await lead.call('thread', { id })).messages, thread.messages);
});

test('stopped mail survives rotation; a running client loses access on revoke or unbind', { timeout: 45_000 }, async t => {
  const { cli, grant, bind, connect, url } = await lab(t);
  bind('Mini', 'ses_sender', grant(work, 'Sender', 'Mini'));
  const invite = grant(work, 'Receiver', 'EOS');
  bind('EOS', 'ses_receiver', invite);
  assert.notEqual(cli('EOS', 'bind', 'ses_copy', invite, '--url', url), 0);

  const mini = await connect('Mini');
  const eos = await connect('EOS');
  const sender = mini('ses_sender');
  const receiver = eos('ses_receiver');
  await receiver.call('status', { state: 'stopped' });
  const { agents } = await sender.call('who');
  assert.equal(agents.find(a => a.alias === 'Receiver')?.state, 'stopped');
  const { id } = await sender.call('send', { to: 'Receiver', text: 'For later' });

  const rotated = grant(work, 'Receiver', 'EOS', '--rotate');
  await receiver.denied('inbox');
  bind('EOS', 'ses_receiver', rotated, '--replace');
  assert.deepEqual((await receiver.call('inbox')).messages.map(m => m.id), [id]);
  assert.equal(cli('Mini', 'revoke', work, 'Receiver'), 0);
  await receiver.denied('who');
  await sender.denied('send', { to: 'Receiver', text: 'After revoke' });
  assert.equal(cli('Mini', 'unbind', 'ses_sender'), 0);
  await sender.denied('who');
});
