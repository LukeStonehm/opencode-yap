import { WebSocket } from 'ws';
import { brokerOrigin } from './gateway.mjs';

// Notifications are disposable hints. HTTPS remains the only data path.
export function follow({ url, token }, role, notify, current = () => true) {
  const origin = brokerOrigin(url).replace(/^http/, 'ws');
  let socket, retry, deadline, stopped = false, delay = 1000;
  function stop() {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(deadline);
    socket?.terminate();
  }
  function valid() {
    if (!stopped && current()) return true;
    stop();
    return false;
  }
  function alive() {
    if (!valid()) return;
    clearTimeout(deadline);
    deadline = setTimeout(() => socket.terminate(), 50_000);
  }
  function connect() {
    if (!valid()) return;
    socket = new WebSocket(`${origin}/v1/live/${role}`, {
      headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 5000,
      followRedirects: false, rejectUnauthorized: true, perMessageDeflate: false, maxPayload: 128,
    });
    socket.on('open', alive);
    socket.on('ping', alive);
    socket.on('message', (data, binary) => {
      if (!valid()) return;
      const hint = data.toString();
      if (binary || !['ready', 'changed'].includes(hint)) return socket.terminate();
      delay = 1000;
      notify(hint);
    });
    socket.on('unexpected-response', (req, res) => {
      res.resume();
      if ([401, 403].includes(res.statusCode) && valid()) {
        stop();
        notify('rejected');
      } else socket.terminate();
    });
    socket.on('error', () => socket.terminate());
    socket.on('close', code => {
      clearTimeout(deadline);
      if (!valid()) return;
      if (code === 4001) { stop(); notify('rejected'); return; }
      notify('offline');
      retry = setTimeout(connect, delay + Math.random() * delay / 4);
      delay = Math.min(delay * 2, 30_000);
    });
  }
  connect();
  return stop;
}
