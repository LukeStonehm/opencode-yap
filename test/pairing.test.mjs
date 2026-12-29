import assert from 'node:assert/strict';
import { generateKeyPairSync, privateDecrypt } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Mailbox } from '../src/mailbox.mjs';
import { pair, seal, sealedFile } from '../src/pairing.mjs';

const member = { workspace: 'work/site', alias: 'QA', server: 'laptop' };

function lab(t) {
  const home = mkdtempSync(join(tmpdir(), 'yap-seal-'));
  const box = new Mailbox(':memory:');
  t.after(() => {
    box.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, box, outbox: join(home, 'outbox') };
}

test('approval requires the recipient’s public key before any grant is issued', t => {
  const { home, outbox } = lab(t);
  const issue = () => assert.fail('invalid key reached issuer');
  const wrong = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  for (const input of ['', 'not a key', '{}', wrong]) {
    assert.throws(() => seal(home, member, input, issue), { code: 'INVALID' });
  }
  assert.equal(existsSync(outbox), false);
});

test('pairing keeps the receiver for retries and reports a cleanup failure after binding', async t => {
  const { home, outbox, box } = lab(t);
  const receiver = join(home, 'pairing', 'ses_review.receiver.json');
  let response = new Response(null, { status: 404 });
  let bound = false;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.redirect, 'error');
    return response;
  });
  const bindings = {
    list: () => [],
    bind: async (_id, grant) => {
      assert.equal(box.call(grant.token, 'who').self, member.alias);
      bound = true;
      // Simulate a filesystem change between committing the binding and cleanup.
      rmSync(receiver);
      mkdirSync(receiver);
    },
  };
  const run = () => pair(home, bindings, 'ses_review', member, 'https://127.0.0.1:17437');
  const pending = await run();
  for (const failed of [new Response(null, { status: 503 }), new Response('short'), new Response(Buffer.alloc(385))]) {
    response = failed;
    await assert.rejects(run(), { code: 'UNAVAILABLE' });
    assert.ok(existsSync(receiver));
    assert.equal(bound, false);
  }
  const receipt = seal(home, member, pending.publicKey, save => box.issue(member, save));
  response = new Response(sealedFile(outbox, receipt.id));
  await assert.rejects(run(), /Session bound.*private receiver file/);
  assert.equal(bound, true);
});

test('sealing checks all identity fields, preserves an existing handoff and rolls back failed rotation', t => {
  const { home, outbox, box } = lab(t);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const recipient = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const grant = box.issue(member);
  if (process.platform !== 'win32') {
    mkdirSync(outbox);
    chmodSync(outbox, 0o755);
    assert.throws(() => seal(home, member, recipient, () => assert.fail('shared outbox')), { code: 'INVALID' });
    chmodSync(outbox, 0o700);
  }
  for (const field of ['workspace', 'alias', 'server']) {
    const changed = { ...member, [field]: 'other' };
    assert.throws(() => seal(home, changed, recipient, save => save(grant)), { code: 'INVALID' });
    assert.deepEqual(readdirSync(outbox), []);
  }
  assert.throws(() => seal(home, member, recipient, save => {
    box.issue({ ...member, rotate: true }, next => { save(next); throw Error('write failed'); });
  }), /write failed/);
  assert.deepEqual(readdirSync(outbox), []);
  assert.equal(box.call(grant.token, 'who').self, member.alias);

  const receipt = seal(home, member, recipient, save => save(grant));
  assert.equal(receipt.expiresInMinutes, 60);
  assert.match(receipt.id, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(receipt).includes(grant.token));
  const path = join(outbox, `${receipt.id}.sealed`);
  const bytes = sealedFile(outbox, receipt.id);
  assert.equal(bytes.length, 384);
  assert.ok(!bytes.includes(grant.token));
  assert.ok(JSON.parse(privateDecrypt({ key: privateKey, oaepHash: 'sha256' }, bytes)).token === grant.token);
  assert.throws(() => seal(home, member, recipient, () => assert.fail('overwrote handoff')), { code: 'EEXIST' });
  assert.ok(readFileSync(path).equals(bytes));

  assert.equal(sealedFile(outbox, `../${receipt.id}`), undefined);
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const link = '0'.repeat(64);
    symlinkSync(path, join(outbox, `${link}.sealed`));
    assert.equal(sealedFile(outbox, link), undefined);
    chmodSync(path, 0o644);
    assert.equal(sealedFile(outbox, receipt.id), undefined);
    chmodSync(path, 0o600);
  }
  const past = new Date(Date.now() - 3_601_000);
  utimesSync(path, past, past);
  assert.equal(sealedFile(outbox, receipt.id), undefined);
});
