import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { inputs, parseInput, sessionSchema, YapError } from './protocol.mjs';
import pkg from '../package.json' with { type: 'json' };

const descriptions = {
  who: 'List teammates and availability in your workspace.',
  send: 'Message one teammate. Use a unique key and reuse it on retry. Answers require replyTo.',
  inbox: 'Read mail. ackThrough marks ALL incoming up to that ID handled; only use after handling every earlier item. summary hides text and topic. wakeSince filters summaries to actionable mail since epoch ms.',
  thread: 'Read both sides of a conversation by message ID, including handled mail.',
  status: 'Set availability. Away and stopped silence wakes.',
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
