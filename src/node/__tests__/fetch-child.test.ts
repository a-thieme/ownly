import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Substitute only the process launcher; exercise real deadline, exit checks,
// private result parsing, environment filtering and cleanup, without Ownly I/O.
test('fetch subprocess enforces exit/result/deadline contract and hides raw logs', async () => {
  const api = await import('../email-agent');
  assert.equal(typeof api.fetchOwnly, 'function');
  const dir = await mkdtemp(path.join(tmpdir(), 'child-test-'));
  const config = {
    workspace: '/ndn/example/w',
    project: 'documents',
    stateDir: dir,
    timeout: 1000,
    env: { SMTP_PASS: 'test-only-password', OWNLY_FAST_JOIN_BUNDLE: 'test-only-bundle' },
  };
  let launches = 0;
  const launch = (code: string) =>
    ((executable: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
      launches++;
      assert.equal(executable, process.execPath);
      assert.ok(args.includes('--refresh'));
      assert.equal(opts?.env?.SMTP_PASS, undefined);
      assert.equal(opts?.env?.OWNLY_FAST_JOIN_BUNDLE, 'test-only-bundle');
      assert.equal(opts?.stdio, 'ignore');
      const resultFile = args[args.indexOf('--result-file') + 1];
      return spawn(executable, ['--input-type=module', '-e', code, resultFile!], opts);
    }) as typeof spawn;
  try {
    const good =
      'import fs from "node:fs";fs.writeFileSync(process.argv[1],JSON.stringify({status:"complete"}));console.error("test-only-secret");';
    assert.deepEqual(await api.fetchOwnly(config, launch(good)), { status: 'complete' });
    await assert.rejects(api.fetchOwnly(config, launch(good + 'process.exit(7)')), /fetch failed/);
    await assert.rejects(
      api.fetchOwnly(config, launch('process.exit(0)')),
      /result missing or invalid/,
    );
    await assert.rejects(
      api.fetchOwnly(
        config,
        launch('import fs from "node:fs";fs.writeFileSync(process.argv[1],"not JSON");'),
      ),
      /result missing or invalid/,
    );
    const start = Date.now();
    await assert.rejects(
      api.fetchOwnly({ ...config, timeout: 50 }, launch('setInterval(()=>{},1000)')),
      /timed out/,
    );
    assert.ok(Date.now() - start < 3000);
    assert.equal(launches, 5, 'no automatic retries');
    assert.deepEqual(
      await readdir(dir),
      [],
      'temporary result directories removed even on failure',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
