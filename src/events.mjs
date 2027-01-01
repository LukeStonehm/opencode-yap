import { randomUUID } from 'node:crypto';
import { EventsExtension } from '@modelcontextprotocol/server/ext/events';
import { z } from 'zod';
import { follow } from './follow.mjs';

// A subscription has no trusted session metadata. Its opaque selector can
// filter empty hints, never open a binding or read mail. Only a successful
// session-authenticated tool call below can establish a member connection.
export function liveEvents(routes) {
  const extension = new EventsExtension();
  const subscriptions = new Map();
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
      if (closed) return;
      // Bootstrap via the automation's own session. A periodic check through
      // that same automation reconciles missed hints with its single cursor.
      const initial = setTimeout(() => signal(watchVersion), 150);
      const timer = setInterval(() => signal(watchVersion), 300_000);
      subscriptions.set(subscriptionId, { watchVersion, initial, timer });
    },
    onUnsubscribe({ subscriptionId }) { remove(subscriptionId); },
  });

  function remove(id) {
    const sub = subscriptions.get(id);
    if (!sub) return;
    clearTimeout(sub.initial);
    clearInterval(sub.timer);
    subscriptions.delete(id);
  }

  async function signal(version) {
    if (![...subscriptions.values()].some(s => s.watchVersion === version)) return;
    const eventId = randomUUID();
    destinations.set(eventId, version);
    try { await event.emit({ eventId, data: {} }); }
    catch { /* A disconnected stream reconciles on its next subscription. */ }
    finally { destinations.delete(eventId); }
  }

  function observe(binding) {
    if (closed) return;
    const { sessionID, watchVersion } = binding;
    const prior = connections.get(sessionID);
    if (prior?.watchVersion === watchVersion) return;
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
      // A proxy can allow inbox reads while denying upgrades. Signalling on
      // rejection would turn that successful read into another failed upgrade.
      if (hint === 'ready' || hint === 'changed') signal(watchVersion);
    }, current);
    connections.set(sessionID, { watchVersion, stop });
  }

  function close() {
    closed = true;
    for (const id of subscriptions.keys()) remove(id);
    for (const { stop } of connections.values()) stop();
    connections.clear();
  }
  return { extension, observe, close };
}
