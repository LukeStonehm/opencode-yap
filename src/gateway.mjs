import { createServer } from 'node:http';
import { attachLive } from './live.mjs';
import { inputs, YapError } from './protocol.mjs';

export const DEFAULT_PORT = 7437;
export const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;
const MAX_BODY = 16 * 1024;
export const serverOptions = { maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 5000 };
const statuses = {
  INVALID: 400, UNAUTHORIZED: 401, NOT_FOUND: 404, CONFLICT: 409, UNAVAILABLE: 503,
};

export function brokerOrigin(value) {
  let url;
  try { url = new URL(value); } catch { /* Reject malformed origins below. */ }
  if (url?.protocol === 'https:' && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new YapError('INVALID', 'Yap requires TLS certificate verification.');
  }
  if (url && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' &&
       ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))) {
    return url.origin;
  }
  throw new YapError('INVALID', 'Use an HTTPS origin or a loopback HTTP origin without credentials or a path.');
}

function reply(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const invalid = () => new YapError('INVALID', 'Expected a small JSON request.');
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      Number(req.headers['content-length']) > MAX_BODY) throw invalid();
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) throw invalid();
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw invalid(); }
}

// Viewer reads and adapter diagnostics are separate from the five tools.
function isEndpoint(name) {
  return name === 'overview' || name === 'watch' || Object.hasOwn(inputs, name);
}

// The loopback broker and private HTTPS listener share routes and size limits.
// No client-controlled URL reaches the forwarder.
export function apiHandler(dispatch) {
  return async (req, res) => {
    try {
      const tool = /^\/v1\/([a-z]+)$/.exec(req.url)?.[1];
      if (req.method !== 'POST' || !isEndpoint(tool)) {
        throw new YapError('NOT_FOUND', 'Unknown endpoint.');
      }
      const token = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.headers.authorization)?.[1];
      if (!token || req.headers.origin !== undefined) throw new YapError('UNAUTHORIZED', 'A valid Yap grant is required.');
      const result = await dispatch(token, tool, await readBody(req));
      reply(res, 200, result);
    } catch (error) {
      if (!req.complete) {
        res.setHeader('Connection', 'close');
        req.resume();
      }
      const known = error instanceof YapError && Object.hasOwn(statuses, error.code);
      const { code, message } = known ? error : { code: 'UNAVAILABLE', message: 'Yap could not process the request.' };
      reply(res, statuses[code], { error: { code, message } });
    }
  };
}

export function createBroker(mailbox, options) {
  const server = createServer(serverOptions, apiHandler((token, tool, args) => {
    if (tool === 'watch') return mailbox.recordWatch(token, args);
    const result = tool === 'overview' ? mailbox.overview(token, args) : mailbox.call(token, tool, args);
    if (result.agents) live.annotate(result);
    return result;
  }));
  const live = attachLive(server, mailbox, options);
  return server;
}

// Only a local operator can set the broker URL. Never follow redirects with a grant.
export async function request({ url, token }, tool, args, { signal } = {}) {
  if (!isEndpoint(tool)) throw new YapError('NOT_FOUND', 'Unknown endpoint.');
  const endpoint = `${brokerOrigin(url)}/v1/${tool}`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: signal ?? AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (tool === 'overview' && [401, 403].includes(res.status)) {
      await res.body?.cancel();
      throw new YapError('UNAUTHORIZED', 'Viewer access rejected.');
    }
    const result = await res.json();
    if (res.ok && result && typeof result === 'object' && !Array.isArray(result)) return result;
    const error = result?.error;
    if (error && Object.hasOwn(statuses, error.code) && statuses[error.code] === res.status &&
        typeof error.message === 'string') {
      throw new YapError(error.code, error.message.includes(token) ? 'Yap request failed.' : error.message);
    }
  } catch (error) {
    if (error instanceof YapError) throw error;
  }
  const advice = tool !== 'send' ? '' : args.key
    ? ' Delivery is unconfirmed. Retry with the same key.'
    : ' Delivery is unconfirmed. No key was supplied; resending can duplicate the message.';
  throw new YapError('UNAVAILABLE', `Yap is unreachable.${advice}`);
}
