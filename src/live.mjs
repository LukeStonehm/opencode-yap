import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { watchGraceMs } from './protocol.mjs';

const digest = value => createHash('sha256').update(value).digest();
const viewerPath = '/v1/live/viewer';
const memberPath = '/v1/live/member';

function credential(req) {
  if (req.method !== 'GET' || ![viewerPath, memberPath].includes(req.url) ||
      req.headers.origin !== undefined || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      req.headers['sec-websocket-version'] !== '13' || req.headers['sec-websocket-protocol'] ||
      !/^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] ?? '')) return;
  return /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.headers.authorization)?.[1];
}

function reject(socket, status = '401 Unauthorized') {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// Node's HTTP close does not close upgraded sockets. Drain them on SIGTERM
// and on programmatic shutdown, including upgrades still awaiting the broker.
function upgrades(server, accept, dispose = () => {}) {
  const sockets = new Set();
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    // An already accepted TCP connection can finish upgrading after close().
    if (!server.listening) return socket.destroy();
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const token = credential(req);
    if (!token) return reject(socket);
    accept(req, socket, head, token);
  });
  const close = server.close.bind(server);
  server.close = callback => {
    dispose();
    for (const socket of sockets) socket.destroy();
    return close(callback);
  };
}

// A fixed loopback tunnel: the broker's ping must reach the actual adapter.
// Rebuild only the required headers; never pass client-provided paths or hosts.
export function forwardLive(server, port, allowed) {
  upgrades(server, (req, socket, head, token) => {
    if (!allowed(req)) return reject(socket, '403 Forbidden');
    const upstream = request({
      host: '127.0.0.1', port, path: req.url === viewerPath ? viewerPath : memberPath, agent: false,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': req.headers['sec-websocket-key'], Authorization: `Bearer ${token}` },
    });
    const timeout = setTimeout(() => upstream.destroy(), 5000);
    socket.once('close', () => { clearTimeout(timeout); upstream.destroy(); });
    upstream.on('error', () => socket.destroy());
    upstream.on('response', res => {
      res.resume();
      reject(socket, res.statusCode === 401 ? undefined : '502 Bad Gateway');
    });
    upstream.on('upgrade', (res, peer, first) => {
      clearTimeout(timeout);
      peer.on('error', () => socket.destroy());
      peer.on('close', () => socket.destroy());
      socket.once('close', () => peer.destroy());
      if (socket.destroyed || res.statusCode !== 101) return peer.destroy();
      socket.setTimeout(0);
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        `Sec-WebSocket-Accept: ${res.headers['sec-websocket-accept']}\r\n\r\n`);
      if (first.length) socket.write(first);
      if (head.length) peer.write(head);
      peer.pipe(socket).pipe(peer);
    });
    upstream.end();
  });
}

export function attachLive(server, mailbox, { heartbeat = 15_000, interval = 500 } = {}) {
  const ws = new WebSocketServer({ noServer: true, maxPayload: 128, perMessageDeflate: false, clientTracking: false });
  const clients = new Map();
  const known = new Map();
  let revision, timer, dirty = false;

  function annotate(report) {
    const keys = new Map(mailbox.liveKeys(report.workspace).map(row => [row.alias, row.key]));
    for (const agent of report.agents) {
      const key = keys.get(agent.alias);
      agent.presence = key && known.get(`${report.workspace}/${agent.alias}`) === key ? 'offline' : 'unknown';
      for (const client of clients.values()) {
        if (client.viewer || client.key !== key) continue;
        agent.presence = client.stale ? 'stale' : 'online';
        if (!client.stale) break;
      }
    }
  }

  function update(socket, client, state, first = false) {
    if (!state) return socket.close(4001, 'Access rejected');
    let changed;
    if (client.viewer) {
      annotate(state);
      // Time alone can make a check overdue, even on an idle workspace.
      client.deadline = Infinity;
      for (const agent of state.agents) {
        if (agent.watch === 'active' || agent.watch === 'failed') {
          client.deadline = Math.min(client.deadline, agent.watchObservedAt + watchGraceMs);
        }
      }
      // Only the public projection can invalidate a viewer, never private text.
      const fingerprint = digest(JSON.stringify(state)).toString('hex');
      changed = client.fingerprint !== fingerprint;
      client.fingerprint = fingerprint;
    } else {
      // A sparse acknowledgement can expose an older pending ID. It isn't new mail.
      changed = state.latest && state.state === 'available' &&
        (state.latest > (client.latest ?? 0) || client.state !== state.state);
      client.latest = state.latest;
      client.state = state.state;
    }
    if (socket.bufferedAmount > 1024) return socket.terminate();
    if (first || changed) socket.send(first ? 'ready' : 'changed');
  }

  function tick() {
    const now = Date.now();
    try {
      const current = mailbox.liveRevision();
      const refresh = dirty || current !== revision;
      dirty = false;
      revision = current;
      for (const [socket, client] of clients) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        const age = now - client.pong;
        if (age >= heartbeat * 3) { socket.terminate(); continue; }
        const stale = age >= heartbeat * 2;
        if (client.stale !== stale) {
          client.stale = stale;
          dirty = true;
        }
        if (refresh || now >= client.deadline) {
          update(socket, client, mailbox.liveState(client.viewer, client.hash));
        }
        if (socket.readyState === WebSocket.OPEN && now - client.ping >= heartbeat) {
          client.ping = now;
          socket.ping(String(now));
        }
      }
    } catch {
      for (const socket of clients.keys()) socket.terminate();
    }
  }

  upgrades(server, (req, socket, head, token) => {
    const viewer = req.url === viewerPath;
    const hash = digest(token);
    let state;
    try { state = mailbox.liveState(viewer, hash); }
    catch { return reject(socket, '503 Unavailable'); }
    if (!state) return reject(socket);
    ws.handleUpgrade(req, socket, head, stream => {
      const now = Date.now();
      const client = { viewer, hash, key: hash.toString('hex').toUpperCase(), ping: now, pong: now, stale: false };
      clients.set(stream, client);
      if (!viewer) { known.set(`${state.workspace}/${state.alias}`, client.key); dirty = true; }
      stream.on('error', () => stream.terminate());
      stream.on('message', () => stream.terminate());
      stream.on('pong', data => {
        if (data.toString() === String(client.ping)) client.pong = Date.now();
      });
      stream.once('close', () => {
        clients.delete(stream);
        if (!viewer) dirty = true;
        if (!clients.size) { clearInterval(timer); timer = undefined; }
      });
      timer ??= setInterval(tick, interval).unref();
      update(stream, client, state, true);
    });
  }, () => { clearInterval(timer); known.clear(); });
  return { annotate };
}
