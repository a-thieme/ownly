import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import ts from 'typescript';

const sourcePath = new URL('../headless.ts', import.meta.url);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

test('headless opens subscriptions then attempts bounded outgoing SOS before drain/export', async () => {
  const source = await readFile(sourcePath, 'utf8');
  const start = source.indexOf('// --- Refresh before export');
  const end = source.indexOf('// --- Drain after refresh', start);
  assert.ok(start > 0 && end > start, 'headless must have an executed refresh-before-drain block');
  const opened = source.lastIndexOf('await waitForProject(', start);
  assert.ok(opened >= 0 && opened < start);
  assert.ok(end < source.indexOf('waitForDrain(proj, options, projDir)', end));
  const block = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const run = new AsyncFunction('options', 'wksp', 'withTimeout', block + '; return refresh;');
  let calls = 0;
  const timeout = async (promise: Promise<unknown>) => promise;
  assert.equal(
    await run(
      { refresh: true, timeout: 100 },
      {
        sosRequest: async () => {
          calls++;
        },
      },
      timeout,
    ),
    'acknowledged',
  );
  assert.equal(calls, 1);
  assert.equal(
    await run(
      { refresh: true, timeout: 100 },
      {
        sosRequest: async () => {
          throw new Error('no peers');
        },
      },
      timeout,
    ),
    'unacknowledged',
  );
  assert.equal(await run({ refresh: false }, {}, timeout), 'not-requested');
  for (const requested of [100, 120_000]) {
    const budget = Math.min(requested, 5_000);
    const budgets: number[] = [];
    assert.equal(
      await run(
        { refresh: true, timeout: requested },
        {
          sosRequest: async (ms: number) => {
            budgets.push(ms);
          },
        },
        async (promise: Promise<unknown>, ms: number) => {
          budgets.push(ms);
          return promise;
        },
      ),
      'acknowledged',
    );
    assert.deepEqual(budgets, [budget, budget]);
  }
});

test('startup ensures a regular identity before importing a fast-join identity', async () => {
  const source = await readFile(sourcePath, 'utf8');
  const boot = source.indexOf('  const files = await bootHeadless(');
  const start = source.indexOf('\n  );', boot) + '\n  );'.length;
  const end = source.indexOf('  const existing =', start);
  assert.ok(boot >= 0 && start > boot && end > start);
  const run = new AsyncFunction('ndn', 'bundle', source.slice(start, end));
  for (const hasIdentity of [false, true]) {
    for (const hasBundle of [false, true]) {
      const calls: string[] = [];
      await run(
        {
          api: {
            list_identity_keys: async () => {
              calls.push('list');
              return { local: hasIdentity ? ['identity'] : [] };
            },
            generate_identity_key: async () => {
              calls.push('generate');
            },
            import_fast_join_identity: async () => {
              calls.push('import');
            },
          },
        },
        hasBundle ? { ephemeralSecret: '', ephemeralCert: '', ownerCert: '' } : null,
      );
      assert.deepEqual(calls, [
        'list',
        ...(!hasIdentity ? ['generate'] : []),
        ...(hasBundle ? ['import'] : []),
      ]);
    }
  }
});

test('headless success result gives exact export root and live file list', async () => {
  const source = await readFile(sourcePath, 'utf8');
  const start = source.indexOf('// --- Machine-readable export');
  const end = source.indexOf('// --- Export result end', start);
  assert.ok(start > 0 && end > start, 'headless must write a success-only export result');
  const dir = await mkdtemp(path.join(tmpdir(), 'export-test-'));
  const resultFile = path.join(dir, 'result.json');
  try {
    const block = ts.transpileModule(source.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const run = new AsyncFunction(
      'options',
      'fs',
      'projDir',
      'proj',
      'resultStatus',
      'refresh',
      block,
    );
    await run(
      { resultFile },
      fs,
      dir,
      { getFileList: () => [{ path: '/agenda.md' }] },
      'complete',
      'acknowledged',
    );
    assert.deepEqual(JSON.parse(await readFile(resultFile, 'utf8')), {
      status: 'complete',
      outputDir: dir,
      files: ['agenda.md'],
      refresh: 'acknowledged',
    });
    assert.equal(fs.statSync(resultFile).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
