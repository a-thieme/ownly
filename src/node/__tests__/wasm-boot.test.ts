import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Build first: this boots the shipped bundle and original public WASM, not --help.
test('built Node consumer boots original WASM without network or browser storage', () => {
  const state = mkdtempSync(path.join(tmpdir(), 'ownly-boot-'));
  const entry = new URL('../../../dist/headless/headless.js', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    let network = 0;
    globalThis.fetch = async () => { network++; throw new Error('network forbidden'); };
    globalThis.WebSocket = class { constructor() { network++; throw new Error('network forbidden'); } };
    const { bootHeadless } = await import(${JSON.stringify(entry)});
    await bootHeadless(${JSON.stringify(state)});
    assert.equal(typeof window, 'undefined');
    assert.equal(typeof globalThis.ndn_api.has_testbed_key, 'function');
    assert.equal(await globalThis.ndn_api.has_testbed_key(), false);
    assert.deepEqual(await globalThis._o.stats.list(), []);
    assert.ok(fs.readdirSync('keychain').length > 0, 'native Go keychain persists trust anchor');
    assert.equal(network, 0);
    console.log('WASM BOOT OK: API ready, native keychain persisted, zero network calls');
    // The email child is launched by absolute process.execPath. Go enables its
    // fetch transport for this argv0 without replacing process/window globals.
    await assert.rejects(globalThis.ndn_api.connect_testbed());
    assert.equal(network, 1, 'Go FCH must reach the denied fetch, not its unsupported TCP/DNS stack');
    console.log('GO FETCH OK: FCH reached denied fetch; no network permitted');
    process.exit(0);
  `;
  try {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(child.status, 0, child.stderr || String(child.error));
    assert.match(child.stdout, /WASM BOOT OK/);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
