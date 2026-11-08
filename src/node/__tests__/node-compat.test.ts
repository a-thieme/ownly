import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { getOriginPrivateDirectory } from 'file-system-access';
import nodeAdapter from 'file-system-access/lib/adapters/node.js';

test('Node OPFS adapter truncates replacements and writes only a byte subview', async () => {
  const { getFileHandle, writeContents } = await import('../../services/opfs');
  const dir = await mkdtemp(path.join(tmpdir(), 'ownly-opfs-'));
  try {
    const root = await getOriginPrivateDirectory(nodeAdapter, dir);
    const handle = await getFileHandle('agenda.md', { create: true, root });
    await writeContents(handle, 'agenda.md', new TextEncoder().encode('long old content'));
    const backing = new TextEncoder().encode('!new!');
    await writeContents(handle, 'agenda.md', backing.subarray(1, 4));
    assert.equal(await readFile(path.join(dir, 'agenda.md'), 'utf8'), 'new');
    await writeContents(handle, 'agenda.md', new Uint8Array());
    assert.equal(await readFile(path.join(dir, 'agenda.md'), 'utf8'), '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Import the shared production modules without inventing a browser in Node.
test('OPFS imports without a browser Worker', async () => {
  const opfs = await import('../../services/opfs');
  assert.equal(typeof opfs.writeContents, 'function');
});

test('scene serialization imports without a browser and preserves version hashing', async () => {
  const { excalidrawToFile } = await import('../../services/excalidraw-types');
  const elements = [{ versionNonce: 42 }, { versionNonce: 99 }];
  let hash = 5381;
  for (const element of elements) hash = (hash << 5) + hash + element.versionNonce;
  assert.equal(excalidrawToFile(elements as never).version, hash >>> 0);
});

test('headless notifications complete without DOM while promise errors propagate', async () => {
  const { Toast } = await import('../../utils/toast');
  const handle = Toast.loading('loading');
  await handle.msg('progress');
  await handle.success('done');
  handle.dismiss();
  await assert.rejects(
    Toast.promise(Promise.reject(new Error('failed')), {
      pending: 'pending',
      success: 'success',
      error: 'error',
    }),
    /failed/,
  );
});
