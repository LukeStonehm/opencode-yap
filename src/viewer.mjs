import { z } from 'zod';
import { readRegular, writeNew } from './files.mjs';
import { brokerOrigin, DEFAULT_URL, request } from './gateway.mjs';
import { grantSchema, viewerAddress, YapError } from './protocol.mjs';

const maxBytes = 4096;
const viewerSchema = viewerAddress.extend({
  token: grantSchema.shape.token,
  url: z.string(),
});

export function issueViewerFile(mailbox, viewer, { out, url = DEFAULT_URL, rotate = false }) {
  if (!out) throw new YapError('INVALID', 'Specify a new private viewer file with --out.');
  const origin = brokerOrigin(url);
  writeNew(out, save => mailbox.issueViewer({ ...viewer, rotate }, grant => {
    const data = `${JSON.stringify({ ...grant, url: origin })}\n`;
    if (Buffer.byteLength(data) > maxBytes) throw new YapError('INVALID', 'Viewer origin is too long.');
    save(data);
  }));
}

export function readViewer(path) {
  try {
    return viewerSchema.parse(JSON.parse(readRegular(path, maxBytes).toString('utf8')));
  } catch {
    throw new YapError('INVALID', 'Expected a valid private viewer file (mode 0600).');
  }
}

export async function overview(path, page) {
  const viewer = readViewer(path);
  const result = await request(viewer, 'overview', page);
  if (result.workspace !== viewer.workspace || JSON.stringify(result).includes(viewer.token)) {
    throw new YapError('INVALID', 'Unexpected overview response from the broker.');
  }
  return result;
}
