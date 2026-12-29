#!/usr/bin/env node
import { writeFileSync, openSync, closeSync, unlinkSync, fsyncSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { once } from 'node:events';
import { Bindings, homePath, privateFile, readGrant, validateSession } from '../src/bindings.mjs';
import { createBroker, DEFAULT_PORT, DEFAULT_URL } from '../src/gateway.mjs';
import { parseAddress, YapError } from '../src/protocol.mjs';

const help = `Yap · private messages for named OpenCode sessions

Broker host:
  yap serve [--port 7437]
  yap grant <workspace> <alias> --server <name> --out <new-file> [--rotate]
  yap revoke <workspace> <alias>

Each participating host:
  yap config                          Print a local OpenCode MCP config fragment
  yap bind <sessionID> <grant-file> [--url <origin>] [--replace]
  yap list                            Show bindings without credentials
  yap unbind <sessionID>
  yap watch <sessionID> [--every "5 minutes"] [--expires "in 8 hours"] [--after <id>]
  yap mcp                             Run the stdio adapter

YAP_HOME selects the private data directory. The broker binds to 127.0.0.1.
Use loopback HTTP or a trusted HTTPS origin. Watch only prints a definition.
`;

const string = { type: 'string' };
const flag = { type: 'boolean' };
const commands = {
  serve: [0, { port: string }],
  grant: [2, { server: string, out: string, rotate: flag }],
  revoke: [2, {}],
  config: [0, {}],
  bind: [2, { url: string, replace: flag }],
  list: [0, {}],
  unbind: [1, {}],
  watch: [1, { every: string, expires: string, after: string }],
  mcp: [0, {}],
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

function print(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }

function issue(mailbox, member, output, rotate) {
  if (!output) throw new YapError('INVALID', 'Specify a new private grant file with --out.');
  // Reserve the filename before changing the credential. Never overwrite an existing grant.
  const fd = openSync(output, 'wx', 0o600);
  try {
    mailbox.issue({ ...member, rotate }, (grant) => {
      writeFileSync(fd, `${JSON.stringify(grant)}\n`);
      fsyncSync(fd);
    });
  } catch (error) {
    unlinkSync(output);
    throw error;
  } finally {
    closeSync(fd);
  }
  return { ...member, written: true };
}

async function broker(command, a, b, options) {
  const { Mailbox } = await import('../src/mailbox.mjs');
  const mailbox = new Mailbox(privateFile(homePath(), 'mailbox.sqlite'));
  try {
    if (command === 'grant') {
      const member = parseAddress({ workspace: a, alias: b, server: options.server }, true);
      return print(issue(mailbox, member, options.out, options.rotate ?? false));
    }
    if (command === 'revoke') return print(mailbox.revoke(parseAddress({ workspace: a, alias: b })));
    const port = number(options.port ?? DEFAULT_PORT, 65535);
    const server = createBroker(mailbox);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const stop = () => server.close();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    print({ url: `http://127.0.0.1:${server.address().port}` });
    await once(server, 'close');
  } finally {
    mailbox.close();
  }
}

async function main([command, ...args]) {
  if (!command || command === '--help' || command === '-h') return process.stdout.write(help);
  const { values, positionals: [a, b] } = parse(command, args);
  const home = homePath();
  if (command === 'config') {
    const command = [process.execPath, fileURLToPath(import.meta.url), 'mcp'];
    return print({ mcp: { servers: { yap: { type: 'local', command, environment: { YAP_HOME: home } } } } });
  }
  if (['serve', 'grant', 'revoke'].includes(command)) return broker(command, a, b, values);

  const routes = new Bindings(home);
  if (command === 'mcp') {
    const { serveMcp } = await import('../src/mcp.mjs');
    return serveMcp((call) => routes.call(call));
  }
  try {
    if (command === 'list') return print(routes.list());
    if (command === 'unbind') return print(routes.unbind(a));
    if (command === 'bind') {
      return print(await routes.bind(validateSession(a), readGrant(b), values.url ?? DEFAULT_URL, values.replace));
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
    EEXIST: 'Output already exists. Use a new grant file.',
    EACCES: 'Access denied. Check the data directory and file permissions.',
    ENOENT: 'File or directory not found.',
    EADDRINUSE: 'Port already in use.',
    ENOSPC: 'Storage full. Check free space before retrying.',
    ERR_SQLITE_ERROR: 'Could not access the Yap database.',
  };
  const detail = error instanceof YapError ? `${error.code}: ${error.message}`
    : reasons[error.code] ?? 'Command failed. Check installation and local configuration.';
  process.stderr.write(`yap: ${detail}\n`);
  process.exitCode = 1;
});
