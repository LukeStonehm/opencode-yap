import {
  constants, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, privateDecrypt, publicEncrypt,
} from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { validateSession } from './bindings.mjs';
import { privateDirectory, readRegular, writeNew } from './files.mjs';
import { brokerOrigin } from './gateway.mjs';
import { grantSchema, YapError } from './protocol.mjs';

const rsaBits = 3072;
const sealedBytes = rsaBits / 8;
const lifetime = 60 * 60 * 1000;
const oaep = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };
const fingerprint = der => createHash('sha256').update(der).digest('hex');
const spki = { type: 'spki', format: 'der' };

function checkMember(grant, expected) {
  if (['workspace', 'alias', 'server'].some(field => grant[field] !== expected[field])) {
    throw new YapError('INVALID', 'Pairing identity does not match the grant.');
  }
}

function recipient(input) {
  try {
    // Accept the public line alone or the complete, credential-free pending result.
    const text = input.trim();
    const pending = text.startsWith('{') ? JSON.parse(text) : undefined;
    const value = pending ? pending.publicKey : text;
    const der = Buffer.from(value, 'base64');
    const id = fingerprint(der);
    if (pending && (pending.status !== 'pending' || pending.id !== id)) throw new Error();
    const key = createPublicKey({ key: der, ...spki });
    if (key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength === rsaBits &&
        key.asymmetricKeyDetails.publicExponent === 65537n && key.export(spki).toString('base64') === value) {
      return { key, id };
    }
  } catch { /* Do not echo the operator's input. */ }
  throw new YapError('INVALID', 'Expected the recipient’s pending JSON or RSA-3072 public key on stdin.');
}

// Reserve the handoff before issuing a new grant. The mailbox commits only after
// the ciphertext is durable; the same helper can seal an existing private grant.
export function seal(home, member, publicKey, provideGrant) {
  const { key, id } = recipient(publicKey);
  const dir = privateDirectory(join(home, 'outbox'));
  writeNew(join(dir, `${id}.sealed`), save => {
    provideGrant(grant => {
      checkMember(grant, member);
      const bytes = Buffer.from(JSON.stringify(grant));
      try {
        save(publicEncrypt({ ...oaep, key }, bytes));
      } finally {
        bytes.fill(0);
      }
    });
  });
  return { ...member, id, expiresInMinutes: lifetime / 60000 };
}

// Only the gateway reads this directory. An unavailable or expired handoff
// looks the same as a pending one. The recipient can retry a lost download.
export function sealedFile(outbox, id) {
  if (!/^[a-f0-9]{64}$/.test(id)) return;
  try {
    const bytes = readRegular(join(outbox, `${id}.sealed`), sealedBytes, { maxAge: lifetime });
    if (bytes.length === sealedBytes) return bytes;
  } catch { /* No file or file is unsuitable for delivery. */ }
}

function receiver(path, context) {
  let saved;
  try {
    saved = JSON.parse(readRegular(path, 8192).toString('utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new YapError('INVALID', 'Cannot read the private pairing key.');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: rsaBits });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeNew(path, save => save(JSON.stringify({ ...context, pem })));
    return privateKey;
  }
  if (Object.keys(context).some(field => saved?.[field] !== context[field])) {
    throw new YapError('CONFLICT', 'Pending pairing belongs to a different session, origin or identity.');
  }
  return createPrivateKey(saved.pem);
}

async function download(url, id) {
  try {
    const response = await fetch(`${url}/setup/${id}.sealed`, {
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 404) return;
      throw new Error();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      if ((size += chunk.length) > sealedBytes) throw new Error();
      chunks.push(chunk);
    }
    if (size === sealedBytes) return Buffer.concat(chunks);
  } catch { /* Never surface network or content diagnostics. */ }
  throw new YapError('UNAVAILABLE', 'Pairing download failed. Check HTTPS, certificate trust and gateway access.');
}

function openGrant(key, envelope) {
  let bytes;
  try {
    bytes = privateDecrypt({ ...oaep, key }, envelope);
    return grantSchema.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new YapError('INVALID', 'Cannot open a valid grant for this pairing key.');
  } finally {
    bytes?.fill(0);
  }
}

export async function pair(home, bindings, sessionID, member, origin, replace = false) {
  validateSession(sessionID);
  const url = brokerOrigin(origin);
  if (!url.startsWith('https://')) throw new YapError('INVALID', 'Pairing requires HTTPS.');
  if (!replace && bindings.list().some(b => b.sessionID === sessionID ||
      (b.workspace === member.workspace && b.alias === member.alias))) {
    throw new YapError('CONFLICT', 'This session or alias is already bound. Check yap list before replacing it.');
  }

  const dir = privateDirectory(join(home, 'pairing'));
  const path = join(dir, `${sessionID}.receiver.json`);
  const key = receiver(path, { sessionID, ...member, url, replace });
  const der = createPublicKey(key).export(spki);
  const id = fingerprint(der);
  const envelope = await download(url, id);
  if (!envelope) return { status: 'pending', id, publicKey: der.toString('base64') };

  const grant = openGrant(key, envelope);
  checkMember(grant, member);
  // Reuse the normal broker identity check and conflict rules. A failed bind
  // keeps the key for retry; no plaintext grant file is created here.
  const result = await bindings.bind(sessionID, grant, url, replace);
  try { unlinkSync(path); } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new YapError('UNAVAILABLE', 'Session bound. Remove the leftover private receiver file before continuing.');
    }
  }
  return { status: 'bound', ...result, id };
}
