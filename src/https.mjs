import { createHash, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { join } from 'node:path';
import { privateDirectory, readRegular } from './files.mjs';
import { apiHandler, DEFAULT_PORT, request, serverOptions } from './gateway.mjs';
import { sealedFile } from './pairing.mjs';
import { forwardLive } from './live.mjs';
import { YapError } from './protocol.mjs';

export const HTTPS_PORT = 17437;
const networks = new BlockList();
for (const [address, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12],
  ['192.168.0.0', 16], ['100.64.0.0', 10]]) networks.addSubnet(address, bits);

function privateIP(ip) {
  return isIPv4(ip) && networks.check(ip);
}

function readArchive(archive, sha256) {
  if (archive === undefined && sha256 === undefined) return;
  if (!/\.(?:tgz|tar\.gz)$/.test(archive) || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new YapError('INVALID', 'Supply a release archive and its SHA-256 digest together.');
  }
  const bytes = readRegular(archive, 16 * 1024 * 1024, { privateOnly: false });
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new YapError('INVALID', 'Expected a gzip release archive matching the supplied SHA-256.');
  }
  return bytes;
}

function respond(req, res, status, body, type = 'application/octet-stream') {
  if (!req.complete) { res.setHeader('Connection', 'close'); req.resume(); }
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

// Separate from the loopback listener. The gateway has no mailbox or bindings
// connection and always forwards to the local broker on a fixed operator port.
export function createGateway({ host, allow = [], allowViewer = [], cert, key, brokerPort = DEFAULT_PORT, pairing, home, archive, sha256 }) {
  const clients = [...allow, ...allowViewer];
  if (!privateIP(host) || !clients.length || !clients.every(privateIP)) {
    throw new YapError('INVALID', 'Use private IPv4 addresses for --host and at least one --allow or --allow-viewer.');
  }
  if (!Number.isInteger(brokerPort) || brokerPort < 1 || brokerPort > 65535) {
    throw new YapError('INVALID', 'Invalid loopback broker port.');
  }
  if (!cert || !key) throw new YapError('INVALID', 'Specify --cert and --key for HTTPS.');
  const chain = readRegular(cert, 1024 * 1024, { privateOnly: false });
  const leaf = new X509Certificate(chain);
  if (!leaf.checkIP(host) || Date.now() < leaf.validFromDate.getTime() || Date.now() >= leaf.validToDate.getTime()) {
    throw new YapError('INVALID', 'Expected a current TLS certificate covering the listener IP.');
  }
  const pkg = readArchive(archive, sha256);
  const outbox = pairing && privateDirectory(join(home, 'outbox'));
  const url = `http://127.0.0.1:${brokerPort}`;
  const forward = apiHandler((token, tool, args) => request({ url, token }, tool, args));
  function allowed(req) {
    const port = req.socket.localPort;
    const viewer = req.url === '/v1/overview' || req.url === '/v1/live/viewer';
    return (viewer ? allowViewer : allow).includes(req.socket.remoteAddress) && req.headers.origin === undefined &&
      (req.headers.host === `${host}:${port}` || (port === 443 && req.headers.host === host));
  }
  const server = createServer({
    ...serverOptions, key: readRegular(key, 64 * 1024), cert: chain,
    minVersion: 'TLSv1.3', handshakeTimeout: 6000, keepAliveTimeout: 4000,
  }, (req, res) => {
    if (!allowed(req)) return respond(req, res, 403);
    if (req.method !== 'GET') return forward(req, res);
    if (pkg && req.url === '/setup/yap.tar.gz') return respond(req, res, 200, pkg, 'application/gzip');
    const id = outbox && /^\/setup\/([a-f0-9]{64})\.sealed$/.exec(req.url)?.[1];
    const bytes = id && sealedFile(outbox, id);
    return bytes ? respond(req, res, 200, bytes) : respond(req, res, 404);
  });
  forwardLive(server, brokerPort, allowed);
  server.on('connection', socket => {
    if (!clients.includes(socket.remoteAddress)) socket.destroy();
  });
  server.maxConnections = 32;
  server.setTimeout(12000, socket => socket.destroy());
  return server;
}
