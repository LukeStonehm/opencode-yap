#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { once } from 'node:events';
import { Bindings, homePath, privateFile, readGrant, validateSession } from '../src/bindings.mjs';
import { writeNew } from '../src/files.mjs';
import { createBroker, DEFAULT_PORT, DEFAULT_URL } from '../src/gateway.mjs';
import { parseAddress, viewerAddress, YapError } from '../src/protocol.mjs';
import { issueViewerFile, overview } from '../src/viewer.mjs';

const help = `Yap · private messages for named OpenCode sessions

Broker host:
  yap serve [--port 7437]
  yap gateway --host <private-ip> [--allow <agent-ip>] [--allow-viewer <viewer-ip>] --cert <pem> --key <pem>
              [--port 17437] [--broker-port 7437] [--pairing] [--archive <tgz> --sha256 <hex>]
  yap grant <workspace> <alias> --server <name> (--out <new-file> | --seal) [--rotate]
  yap seal <workspace> <alias> --server <name> --grant <private-file>
  yap revoke <workspace> <alias>
  yap coordinator <workspace> <alias> [--replace]
  yap review <workspace> <id> --version <version> (--approve | --changes <next>)
  yap viewer <workspace> <device> --out <new-file> [--url <origin>] [--rotate]
  yap revoke-viewer <workspace> <device>

Read-only viewer:
  yap overview <viewer-file> [--before <id>] [--activity-before <id>]
  yap listen <viewer-file>            Stream viewer refresh hints only
  Viewer files store the broker origin (default ${DEFAULT_URL}).
  Overview prints JSON and exits 2 if the broker rejects the viewer grant.
  Shared focus includes any status emoji. Member-only detail stays hidden.
  Pending counts unacknowledged messages needing attention. Unanswered counts
  questions without an explicit answer.

Each participating host:
  yap config [--ca <pem>]             Print a local OpenCode MCP config fragment
  yap bind <sessionID> <grant-file> [--url <origin>] [--replace]
  yap pair <sessionID> <workspace> <alias> --server <name> --url <https-origin> [--replace]
  yap list                            Show bindings without credentials
  yap unbind <sessionID>
  yap watch <sessionID> [--every "5 minutes"] [--expires "in 8 hours"] [--after <id>]
  yap migrate-watch <sessionID>       Print guarded Code Mode update for an existing event watch
  yap mcp [--batch-ms <0-5000>]       Group inbox changes for 1500 ms by default

YAP_HOME selects the private data directory. Serve binds only to 127.0.0.1.
Allow at least one peer. Repeat each flag by role; use both on a dual-role host.
Use NODE_EXTRA_CA_CERTS for a private HTTPS certificate.
Pair prints a public key; seal or grant --seal reads it on stdin. Repeat pair to bind.
Watch prints an MCP event definition with five-minute reconciliation. --every selects a timer
in whole seconds, minutes, hours or days (up to seven days).
Watches defer bursts after six chat wakes in ten minutes. No watch is installed.
Overview includes attention and 24-hour delivery diagnostics. Only a local
operator can approve technically verified work marked for human review.
Use inbox ackIds for processed incoming mail. Acknowledging work never completes it.
The adapter connects for presence after a bound session's first successful call.
`;

const string = { type: 'string' };
const flag = { type: 'boolean' };
const commands = {
  serve: [0, { port: string }],
  gateway: [0, {
    host: string, allow: { ...string, multiple: true }, 'allow-viewer': { ...string, multiple: true }, cert: string, key: string,
    port: string, 'broker-port': string, pairing: flag, archive: string, sha256: string,
  }],
  grant: [2, { server: string, out: string, seal: flag, rotate: flag }],
  seal: [2, { server: string, grant: string }],
  revoke: [2, {}],
  coordinator: [2, { replace: flag }],
  review: [2, { version: string, approve: flag, changes: string }],
  'migrate-watch': [1, {}],
  viewer: [2, { out: string, url: string, rotate: flag }],
  'revoke-viewer': [2, {}],
  overview: [1, { before: string, 'activity-before': string }],
  listen: [1, {}],
  config: [0, { ca: string }],
  bind: [2, { url: string, replace: flag }],
  pair: [3, { server: string, url: string, replace: flag }],
  list: [0, {}],
  unbind: [1, {}],
  watch: [1, { every: string, expires: string, after: string }],
  mcp: [0, { 'batch-ms': string }],
};

function parse(command, args) {
  if (!Object.hasOwn(commands, command)) throw new YapError('INVALID', 'Unknown command. See yap --help.');
  const [count, options] = commands[command];
  try {
    const parsed = parseArgs({ args, options, allowPositionals: true });
    if (parsed.positionals.length === count) return parsed;
  } catch { /* Avoid echoing arguments, which may contain private values. */ }
  throw new YapError('INVALID', `Invalid arguments for ${command}. See yap --help.`);
}

function number(value, max = Number.MAX_SAFE_INTEGER) {
  if (!/^\d+$/.test(value) || Number(value) > max) throw new YapError('INVALID', 'Invalid numeric option.');
  return Number(value);
}

function cursor(value) {
  const id = number(value);
  if (!id) throw new YapError('INVALID', 'Expected a positive cursor ID.');
  return id;
}

function print(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }

async function publicInput() {
  const invalid = () => new YapError('INVALID', 'Pipe the recipient’s public pairing key to stdin.');
  if (process.stdin.isTTY) throw invalid();
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 2048) throw invalid();
  }
  if (!text.trim()) throw invalid();
  return text;
}

async function listen(server, host, port, scheme) {
  server.listen(port, host);
  await once(server, 'listening');
  const stop = () => server.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  print({ url: `${scheme}://${host}:${server.address().port}` });
  await once(server, 'close');
}

async function broker(command, a, b, options) {
  const { Mailbox } = await import('../src/mailbox.mjs');
  const mailbox = new Mailbox(privateFile(homePath(), 'mailbox.sqlite'));
  try {
    if (command === 'grant') {
      const member = parseAddress({ workspace: a, alias: b, server: options.server }, true);
      if (!!options.out === !!options.seal) throw new YapError('INVALID', 'Choose either --out or --seal.');
      const issue = save => mailbox.issue({ ...member, rotate: options.rotate ?? false }, save);
      if (options.seal) {
        const { seal } = await import('../src/pairing.mjs');
        return print(seal(homePath(), member, await publicInput(), issue));
      }
      writeNew(options.out, save => issue(grant => save(`${JSON.stringify(grant)}\n`)));
      return print({ ...member, written: true });
    }
    if (command === 'revoke') return print(mailbox.revoke(parseAddress({ workspace: a, alias: b })));
    if (command === 'coordinator') {
      const member = parseAddress({ workspace: a, alias: b });
      return print(mailbox.setCoordinator({ ...member, replace: options.replace ?? false }));
    }
    if (command === 'review') {
      if (!!options.approve === (options.changes !== undefined)) {
        throw new YapError('INVALID', 'Choose --approve or --changes.');
      }
      return print(mailbox.review({ workspace: a, id: cursor(b), version: cursor(options.version),
        ...(options.approve ? { action: 'approve' } : { action: 'human_changes', next: options.changes }) }));
    }
    if (command === 'viewer' || command === 'revoke-viewer') {
      const viewer = viewerAddress.safeParse({ workspace: a, device: b });
      if (!viewer.success) throw new YapError('INVALID', 'Use a lowercase workspace path and a simple device name.');
      if (command === 'revoke-viewer') return print(mailbox.revokeViewer(viewer.data));
      issueViewerFile(mailbox, viewer.data, options);
      return print({ ...viewer.data, written: true });
    }
    const port = number(options.port ?? DEFAULT_PORT, 65535);
    await listen(createBroker(mailbox), '127.0.0.1', port, 'http');
  } finally {
    mailbox.close();
  }
}

async function main([command, ...args]) {
  if (!command || command === '--help' || command === '-h') return process.stdout.write(help);
  const { values, positionals: [a, b, c] } = parse(command, args);
  const home = homePath();
  if (command === 'config') {
    const command = [process.execPath, fileURLToPath(import.meta.url), 'mcp'];
    const environment = { YAP_HOME: home };
    if (values.ca) environment.NODE_EXTRA_CA_CERTS = resolve(values.ca);
    return print({ mcp: { servers: { yap: { type: 'local', protocol: '2026-07-28', command, environment } } } });
  }
  if (command === 'gateway') {
    const { createGateway, HTTPS_PORT } = await import('../src/https.mjs');
    const port = number(values.port ?? HTTPS_PORT, 65535);
    const brokerPort = number(values['broker-port'] ?? DEFAULT_PORT, 65535);
    const gateway = createGateway({ ...values, allowViewer: values['allow-viewer'], home, brokerPort });
    return listen(gateway, values.host, port, 'https');
  }
  if (command === 'seal') {
    const { seal } = await import('../src/pairing.mjs');
    const member = parseAddress({ workspace: a, alias: b, server: values.server }, true);
    if (!values.grant) throw new YapError('INVALID', 'Specify an existing private grant with --grant.');
    return print(seal(home, member, await publicInput(), save => save(readGrant(values.grant))));
  }
  if (['serve', 'grant', 'revoke', 'coordinator', 'review', 'viewer', 'revoke-viewer'].includes(command)) {
    return broker(command, a, b, values);
  }
  if (command === 'listen') {
    const { readViewer } = await import('../src/viewer.mjs');
    const { follow } = await import('../src/follow.mjs');
    const viewer = readViewer(a);
    return follow(viewer, 'viewer', event => {
      if (event === 'rejected') process.exitCode = 2;
      process.stdout.write(`${event}\n`);
    });
  }
  if (command === 'overview') {
    const page = {};
    if (values.before !== undefined) page.before = cursor(values.before);
    if (values['activity-before'] !== undefined) page.activityBefore = cursor(values['activity-before']);
    return print(await overview(a, page));
  }

  const routes = new Bindings(home);
  if (command === 'mcp') {
    const { serveMcp } = await import('../src/mcp.mjs');
    const batchMs = values['batch-ms'] === undefined ? undefined : number(values['batch-ms'], 5000);
    return serveMcp((call, observe) => routes.call(call, observe), routes, { batchMs });
  }
  try {
    if (command === 'list') return print(routes.list());
    if (command === 'unbind') return print(routes.unbind(a));
    if (command === 'bind') {
      return print(await routes.bind(validateSession(a), readGrant(b), values.url ?? DEFAULT_URL, values.replace));
    }
    if (command === 'pair') {
      const { pair } = await import('../src/pairing.mjs');
      const member = parseAddress({ workspace: b, alias: c, server: values.server }, true);
      return print(await pair(home, routes, a, member, values.url, values.replace));
    }
    if (command === 'migrate-watch') {
      const { migration } = await import('../src/watch.mjs');
      return process.stdout.write(migration(a, routes.get(a)) + '\n');
    }
    if (command === 'watch') {
      const { watchDefinition } = await import('../src/watch.mjs');
      const { workspace, alias, watchVersion } = routes.get(a);
      return print(watchDefinition({
        workspace, alias, watchVersion, every: values.every, expires: values.expires, after: number(values.after ?? 0),
      }));
    }
  } finally {
    routes.close();
  }
}

process.umask(0o077);
main(process.argv.slice(2)).catch((error) => {
  const reasons = {
    EEXIST: 'Output already exists. Check the existing grant or pairing before retrying.',
    EACCES: 'Access denied. Check the data directory and file permissions.',
    ENOENT: 'File or directory not found.',
    EADDRINUSE: 'Port already in use.',
    ENOSPC: 'Storage full. Check free space before retrying.',
    ERR_SQLITE_ERROR: 'Could not access the Yap database.',
  };
  const detail = error instanceof YapError ? `${error.code}: ${error.message}`
    : reasons[error.code] ?? 'Command failed. Check installation and local configuration.';
  process.stderr.write(`yap: ${detail}\n`);
  process.exitCode = process.argv[2] === 'overview' && error instanceof YapError && error.code === 'UNAUTHORIZED' ? 2 : 1;
});
