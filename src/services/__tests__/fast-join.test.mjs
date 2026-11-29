import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFastJoinBundle, serializeFastJoinBundle } from '../fast-join.ts';

const invitation = {
  v: 6, label: 'Team', wksp: '/team', inviteeIdentity: '/alice',
  ownerCert: Uint8Array.of(1), ephemeralSecret: Uint8Array.of(2), ephemeralCert: Uint8Array.of(3),
};

const readWire = link => JSON.parse(Buffer.from(link, 'base64url').toString());

test('a v6 invitation carries bootstrap credentials but no workspace encryption key', () => {
  const link = serializeFastJoinBundle({ ...invitation, psk: 'unused' });
  assert.deepEqual(parseFastJoinBundle(link), invitation);
  assert.equal(Object.hasOwn(readWire(link), 'psk'), false);
});

test('the previous invitation format is rejected even with all credentials present', () => {
  const old = { ...readWire(serializeFastJoinBundle(invitation)), v: 5, psk: 'unused' };
  const link = Buffer.from(JSON.stringify(old)).toString('base64url');
  assert.throws(() => parseFastJoinBundle(link), /Unsupported fast join link version/);
});
