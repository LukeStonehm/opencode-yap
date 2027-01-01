import { randomUUID } from 'node:crypto';
import { EventsExtension } from '@modelcontextprotocol/server/ext/events';
import { z } from 'zod';
import { follow } from './follow.mjs';
import { request } from './gateway.mjs';
import { reconciliationMs } from './protocol.mjs';

// A subscription has no trusted session metadata. Its opaque selector can
// filter empty hints, never open a binding or read mail. Only a successful
// session-authenticated tool call below can establish a member connection.
export function liveEvents(routes, { batchMs = 1500 } = {}) {
  const extension = new EventsExtension();
  const signals = watchSignals(emit, report, batchMs);
  const connections = new Map();
  const destinations = new Map();
  let closed = false;
  const event = extension.registerEvent('inbox.changed', {
    description: 'Run the bound Yap inbox check. No mail or identity in the payload.',
    inputSchema: z.strictObject({ watchVersion: z.string().length(36) }),
    payloadSchema: z.strictObject({}),
    emitOnly: true, replay: false, delivery: { poll: false, webhook: false },
    match: (_, input, args) => destinations.get(input.eventId) === args.watchVersion,
    onSubscribe({ subscriptionId }, { watchVersion }) {
      if (!closed) signals.add(subscriptionId, watchVersion);
    },
    onUnsubscribe({ subscriptionId }) { signals.remove(subscriptionId); },
  });

  async function emit(version) {
    const eventId = randomUUID();
    destinations.set(eventId, version);
    try { await event.emit({ eventId, data: {} }); }
    finally { destinations.delete(eventId); }
  }

  // Only an authenticated connection can report. Serialize observations
  // without making inbox reads or delivery wait for diagnostics.
  function report(version, outcome, duplicate) {
    const connection = [...connections.values()].find(c => c.watchVersion === version);
    if (!connection) return;
    connection.reporting = (connection.reporting ?? Promise.resolve()).then(() => {
      if (!closed && connection.current()) return request(connection.binding, 'watch', { outcome, duplicate });
    }).catch(() => {}); // A lost report ages out at the broker.
  }

  function observe(binding, checked) {
    if (closed) return;
    const { sessionID, watchVersion } = binding;
    const prior = connections.get(sessionID);
    if (prior?.watchVersion !== watchVersion) {
      prior?.stop();
      function current() {
        try {
          if (routes.get(sessionID).watchVersion === watchVersion) return true;
        } catch { /* unbound */ }
        if (connections.get(sessionID)?.watchVersion === watchVersion) connections.delete(sessionID);
        return false;
      }
      const stop = follow(binding, 'member', hint => {
        if (hint === 'rejected') connections.delete(sessionID);
        signals.hint(watchVersion, hint);
      }, current);
      connections.set(sessionID, { binding, watchVersion, current, stop });
    }
    if (checked) signals.checked(watchVersion);
  }

  function close() {
    closed = true;
    signals.close();
    for (const { stop } of connections.values()) stop();
    connections.clear();
  }
  return { extension, observe, close };
}

// Group empty hints per selector. Neither the scheduler nor diagnostics ever
// receive a grant, message, workspace name or inbox cursor.
export function watchSignals(emit, report, batchMs) {
  const subscriptions = new Map();
  const channels = new Map();

  function add(id, version) {
    if (subscriptions.has(id)) return;
    let channel = channels.get(version);
    if (!channel) {
      channel = { version, count: 0 };
      channel.timer = setInterval(() => signal(channel), reconciliationMs);
      channels.set(version, channel);
    }
    channel.count++;
    subscriptions.set(id, channel);
    channel.initial ??= setTimeout(() => signal(channel), 150);
  }

  function remove(id) {
    const channel = subscriptions.get(id);
    if (!channel) return;
    subscriptions.delete(id);
    if (--channel.count) return;
    clearTimeout(channel.initial);
    clearTimeout(channel.batch);
    clearTimeout(channel.pending);
    clearInterval(channel.timer);
    channels.delete(channel.version);
    report(channel.version, 'ended', false);
  }

  async function signal(channel) {
    clearTimeout(channel.initial);
    clearTimeout(channel.batch);
    channel.initial = channel.batch = undefined;
    // The generated action has a 30s timeout. More hints must not postpone
    // failure detection indefinitely. A subsequent check can recover.
    const failed = () => {
      clearTimeout(channel.pending);
      channel.pending = undefined;
      report(channel.version, 'failed', channel.count > 1);
    };
    const pending = channel.pending ??= setTimeout(failed, 45_000);
    try { await emit(channel.version); }
    catch {
      if (channel.count && channel.pending === pending) failed();
    }
  }

  function hint(version, kind) {
    const channel = channels.get(version);
    if (!channel) return;
    // Fixed window from the first change. Reconnects and scheduled checks
    // flush queued changes immediately.
    if (kind === 'ready') signal(channel);
    if (kind === 'changed') channel.batch ??= setTimeout(() => signal(channel), batchMs);
  }

  function checked(version) {
    const channel = channels.get(version);
    if (!channel?.pending) return;
    clearTimeout(channel.pending);
    channel.pending = undefined;
    report(version, 'checked', channel.count > 1);
  }

  function close() {
    for (const id of subscriptions.keys()) remove(id);
  }

  return { add, remove, hint, checked, close };
}
