import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSyncFs } from '../sync-fs';

test('Go directory reads accept path and callback without options synchronously', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownly-readdir-'));
  try {
    fs.writeFileSync(path.join(dir, 'entry.cert'), 'certificate');
    let called = false;
    Reflect.apply(createSyncFs().readdir, null, [
      dir,
      (error: unknown, files: string[]) => {
        assert.equal(error, null);
        assert.deepEqual(files, ['entry.cert']);
        called = true;
      },
    ]);
    assert.equal(called, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Exercise the actual shim against disk, including numeric-offset forms that
// current Node typings intentionally no longer expose as readSync overloads.
for (const { name, args, expected, next } of [
  { name: 'buffer only', args: [], expected: 'abcd', next: 'e' },
  { name: 'offset only', args: [1], expected: '.abc', next: 'd' },
  { name: 'length with omitted cursor', args: [1, 2], expected: '.ab.', next: 'c' },
  { name: 'length with null cursor', args: [1, 2, null], expected: '.ab.', next: 'c' },
  { name: 'length with undefined cursor', args: [1, 2, undefined], expected: '.ab.', next: 'c' },
  { name: 'explicit position', args: [1, 2, 3], expected: '.de.', next: 'a' },
]) {
  test(`sync fs readSync supports ${name}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownly-sync-fs-'));
    const file = path.join(dir, 'input');
    fs.writeFileSync(file, 'abcdef');
    const fd = fs.openSync(file, 'r');
    try {
      const shim = createSyncFs();
      const backing = Buffer.from('!....!');
      const buffer = new Uint8Array(backing.buffer, backing.byteOffset + 1, 4);
      const count = Reflect.apply(shim.readSync, shim, [fd, buffer, ...args]);
      assert.equal(count, expected.replaceAll('.', '').length);
      assert.equal(backing.toString(), `!${expected}!`);
      const following = Buffer.alloc(1);
      assert.equal(shim.readSync(fd, following), 1);
      assert.equal(following.toString(), next);
    } finally {
      fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const position of [null, undefined, 3]) {
  test(`sync fs callback read completes synchronously with cursor ${position}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownly-sync-fs-'));
    const file = path.join(dir, 'input');
    fs.writeFileSync(file, 'abcdef');
    const fd = fs.openSync(file, 'r');
    try {
      const shim = createSyncFs();
      const buffer = Buffer.from('....');
      let called = false;
      Reflect.apply(shim.read, shim, [
        fd,
        buffer,
        1,
        2,
        position,
        (error: NodeJS.ErrnoException | null, count: number) => {
          assert.equal(error, null);
          assert.equal(count, 2);
          called = true;
        },
      ]);
      assert.equal(called, true);
      assert.equal(buffer.toString(), position === 3 ? '.de.' : '.ab.');
      const following = Buffer.alloc(1);
      shim.readSync(fd, following);
      assert.equal(following.toString(), position === 3 ? 'a' : 'c');
    } finally {
      fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
