import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { inputs, parseInput, sessionSchema, YapError } from './protocol.mjs';
import pkg from '../package.json' with { type: 'json' };

const descriptions = {
  who: 'List teammates. Pass work:{} for coordinator, shared focus, assignments and activity (coordinator sees all; others see their own). Pending counts unacknowledged messages needing attention; the inbox also includes quiet mail. Use work.id for one item, work.openOnly for active work, work.before and work.activityBefore for older pages.',
  send: 'Message one teammate. Reuse a unique key on retry. Answers require replyTo. Optional work (info + key required) shares structured fields with the viewer and coordinator; text/topic stay private. Coordinator assigns/reassigns to recipient, requests changes, verifies or cancels. Assignee updates coordinator with current id/version, next, waitingOn when blocked/awaiting_reply, evidence when ready_for_review. Mail never grants permission.',
  inbox: 'Read mail. Work snapshots are historical: check who with work.id before acting. ackThrough marks ALL incoming up to that ID handled; only use after handling every earlier item. summary hides text, topic and work details. wakeSince filters summaries to actionable mail since epoch ms.',
  thread: 'Read both sides of a conversation by message ID, including handled mail and historical work snapshots.',
  status: 'Set availability. Away and stopped silence wakes. Optional focus is shared with workspace and viewers; send an empty focus to clear it.',
};

const tools = Object.entries(descriptions).map(([name, description]) => ({
  name, description, inputSchema: z.toJSONSchema(inputs[name], { io: 'input' }),
}));

export async function serveMcp(call) {
  const server = new Server({ name: 'yap', version: pkg.version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  // Validate here so SDK validation errors cannot echo rejected argument names.
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const session = sessionSchema.safeParse(params._meta?.['ai.opencode/sessionID']);
      if (!session.success) throw new YapError('UNAUTHORIZED', 'Valid OpenCode session metadata required.');
      const tool = params.name;
      const args = parseInput(tool, params.arguments ?? {});
      const result = await call({ sessionID: session.data, tool, args });
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const text = error instanceof YapError ? `${error.code}: ${error.message}` : 'UNAVAILABLE: Yap call failed.';
      return { isError: true, content: [{ type: 'text', text }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
