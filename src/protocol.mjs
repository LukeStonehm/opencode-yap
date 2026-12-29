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
const short = (size) => z.string().trim().max(size).regex(/^[^\x00-\x1f\x7f]*$/).default('');

export const inputs = {
  who: z.strictObject({}),
  send: z.strictObject({
    to: name,
    kind: z.enum(['info', 'question', 'answer', 'blocker']).default('info'),
    text: z.string().trim().min(1).max(1200).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/),
    topic: short(100),
    replyTo: id.optional(),
    key: z.string().regex(/^[A-Za-z0-9_.:-]{1,96}$/).optional(),
  }),
  inbox: z.strictObject({
    ...page,
    summary: z.boolean().default(false),
    ackThrough: id.optional(),
    wakeSince: z.int().nonnegative().optional(),
  }),
  thread: z.strictObject({ id, ...page }),
  status: z.strictObject({
    state: z.enum(['available', 'busy', 'away', 'stopped']),
    detail: short(140),
  }),
};

export function parseInput(tool, args) {
  if (!Object.hasOwn(inputs, tool)) throw new YapError('NOT_FOUND', 'Unknown tool.');
  const result = inputs[tool].safeParse(args);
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
