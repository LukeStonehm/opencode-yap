import { z } from 'zod';

// These messages are safe to return to the caller. Other errors stay on the host.
export class YapError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'YapError';
    this.code = code;
  }
}

const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/);
const workspace = z.string().max(96).regex(/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/);
const id = z.int().positive();
const page = { after: z.int().nonnegative().default(0), limit: z.int().min(1).max(25).default(20) };
const line = size => z.string().trim().max(size).regex(/^[^\x00-\x1f\x7f]*$/);
const short = size => line(size).default('');
const focus = line(140);
const shared = size => line(size).min(1).refine(value => value.isWellFormed());
const link = shared(512).refine(value => {
  if (!/^https:\/\/[^\s\\]+$/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
});
const change = { id, version: id };
const next = shared(240);
const work = z.union([
  z.strictObject({ action: z.literal('assign'), title: shared(140), next, link: link.optional() }),
  z.strictObject({
    action: z.literal('update'), ...change,
    state: z.enum(['in_progress', 'blocked', 'awaiting_reply', 'ready_for_review']),
    next, waitingOn: shared(160).optional(), evidence: shared(600).optional(),
  }),
  z.strictObject({ action: z.literal('reassign'), ...change, next }),
  z.strictObject({ action: z.literal('request_changes'), ...change, next }),
  z.strictObject({ action: z.enum(['verify', 'cancel']), ...change }),
]);
export const overviewSchema = z.strictObject({ before: id.optional(), activityBefore: id.optional() });
export const viewerAddress = z.strictObject({ workspace, device: name });
// Adapter diagnostics are never accepted as MCP tool arguments.
export const watchReport = z.strictObject({
  outcome: z.enum(['checked', 'failed', 'ended']),
  duplicate: z.boolean(),
});
export const reconciliationMs = 300_000;
export const watchGraceMs = reconciliationMs + 120_000;

export const inputs = {
  who: z.strictObject({
    work: overviewSchema.extend({ id: id.optional(), openOnly: z.boolean().optional() }).optional(),
  }),
  send: z.strictObject({
    to: name,
    kind: z.enum(['info', 'question', 'answer', 'blocker']).default('info'),
    text: z.string().trim().min(1).max(1200).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/),
    topic: short(100),
    replyTo: id.optional(),
    key: z.string().regex(/^[A-Za-z0-9_.:-]{1,96}$/).optional(),
    work: work.optional(),
  }),
  inbox: z.strictObject({
    ...page,
    summary: z.boolean().default(false),
    ackIds: z.array(id).min(1).max(25).refine(ids =>
      ids.every((value, i) => !i || value > ids[i - 1])).optional(),
    wakeSince: z.int().nonnegative().optional(),
  }),
  thread: z.strictObject({ id, ...page }),
  status: z.strictObject({
    state: z.enum(['available', 'busy', 'away', 'stopped']),
    detail: short(140),
    focus: focus.optional(),
    emoji: z.string().refine(value => /^\p{RGI_Emoji}$/v.test(value)).optional(),
  }),
};

export function parseInput(tool, args) {
  if (!Object.hasOwn(inputs, tool)) throw new YapError('NOT_FOUND', 'Unknown tool.');
  const result = inputs[tool].safeParse(args);
  if (result.success && tool === 'inbox' && result.data.ackIds) {
    if (Object.keys(args).length !== 1) throw new YapError('INVALID', 'Send ackIds alone.');
    return { ackIds: result.data.ackIds };
  }
  // Send a single shared line so existing brokers and viewers need no upgrade.
  if (result.success && tool === 'status' && result.data.emoji !== undefined) {
    const { emoji, ...status } = result.data;
    const combined = focus.safeParse(status.focus ? `${emoji} ${status.focus}` : emoji);
    if (!combined.success) throw new YapError('INVALID', 'Invalid status arguments: focus.');
    return { ...status, focus: combined.data };
  }
  if (result.success) return result.data;
  const field = result.error.issues[0]?.path[0];
  const suffix = Object.hasOwn(inputs[tool].shape, field) ? `: ${field}` : '';
  throw new YapError('INVALID', `Invalid ${tool} arguments${suffix}.`);
}

const address = z.strictObject({ workspace, alias: name });
const member = address.extend({ server: name });
export const grantSchema = member.extend({ token: z.string().min(32).max(256).regex(/^[A-Za-z0-9_-]+$/) });
export const sessionSchema = z.string().regex(/^ses_[A-Za-z0-9_-]{1,128}$/);

export function parseAddress(fields, withServer = false) {
  const result = (withServer ? member : address).safeParse(fields);
  if (!result.success) {
    throw new YapError('INVALID', 'Use a lowercase workspace path and simple names for alias and server.');
  }
  return result.data;
}
