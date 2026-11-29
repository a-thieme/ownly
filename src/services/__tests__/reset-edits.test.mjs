import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createJiti } from 'jiti';
import { NodeProjDb } from '../database/proj_db_node.ts';

const jiti = createJiti(import.meta.url, { alias: { '@': join(import.meta.dirname, '../..') } });
const { SvsProvider } = await jiti.import('../svs-provider.ts');
const Y = await jiti.import('yjs');

test('a reset defers only affected Yjs documents across restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ownly-reset-edits-'));
  const prev = globalThis._o;
  globalThis._o = { ProjDb: class extends NodeProjDb { constructor(name) { super(join(dir, name)); } } };
  let key = 'first', refuse = false, provider;
  const attempts = [], peer = new Y.Doc();
  const api = {
    group: '/test/reset',
    svs_alo: async () => ({
      subscribe: async () => {}, start: async () => {}, stop: async () => {},
      pub_yjs_delta: async (uuid, update) => {
        attempts.push([uuid, key]);
        if (!key) throw new Error('no current key');
        if (refuse) throw new Error('publication failed');
        if (uuid === 'chat') Y.applyUpdateV2(peer, update);
      },
    }),
  };
  const open = async () => {
    provider = await SvsProvider.createPaused(api, 'root');
    provider.setMlsCallbacks({ yjsWriteState: () => key ? 'ready' : 'waiting' });
    await provider.start();
  };
  t.after(async () => {
    await provider?.destroy();
    peer.destroy();
    globalThis._o = prev;
    await rm(dir, { recursive: true, force: true });
  });

  await open();
  (await provider.getDoc('unrelated')).getText().insert(0, 'do not replay');
  await provider.flushDoc('unrelated');
  const chat = (await provider.getDoc('chat')).getText();
  chat.insert(0, 'saved');
  await provider.flushDoc('chat');
  assert.equal(peer.getText().toString(), 'saved');
  attempts.length = 0;

  chat.insert(chat.length, ' before'); // still in the normal typing debounce
  key = null;
  chat.insert(chat.length, ' during');
  await provider.flushDoc('unrelated'); // empty flush must not mark a previously saved document
  await wait(600);
  const disk = new Y.Doc();
  await provider.readInto(disk, 'chat');
  assert.equal(disk.getText().toString(), 'saved before during');
  disk.destroy();
  assert.deepEqual(attempts, []);

  chat.insert(chat.length, ' before close');
  await provider.destroy();
  await open();
  const reopened = (await provider.getDoc('chat')).getText().toString();
  assert.equal(reopened, 'saved before during before close');
  assert.deepEqual(attempts, []);
  key = 'readmitted';
  refuse = true;
  await provider.replayResetEdits(); // the same hook called by MLS key installation
  assert.equal(peer.getText().toString(), 'saved');
  assert.deepEqual(attempts, [['chat', 'readmitted']]);
  refuse = false;
  attempts.length = 0;
  await provider.destroy();
  await open(); // a restored key retries the unacknowledged reset edits without another edit
  assert.equal(peer.getText().toString(), reopened);
  assert.deepEqual(attempts, [['chat', 'readmitted']]);
  await provider.replayResetEdits();
  assert.equal(attempts.length, 1, 'successful replay was not acknowledged');
});
