import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

for (const target of ['source', 'bundle']) {
  // Exercise the exported production orchestration, not a reconstructed copy.
  test(`sync project (${target}) opens subscriptions, refreshes, drains, then exports`, async () => {
    const { syncProject } =
      target === 'source'
        ? await import('../headless')
        : await import(new URL('../../../dist/headless/headless.js', import.meta.url).href);
    const root = await mkdtemp(path.join(tmpdir(), 'ownly-drain-'));
    const calls: string[] = [];
    const proj = {
      // Upstream WorkspaceProj returns an absolute-looking NDN group path.
      getFsBasePath: () => '/ndn/example/workspace/documents',
      getFileList: () => [{ path: '/agenda.md', uuid: 'agenda' }],
      provider: { needsSync: async (_uuid: string, mtime: number) => (mtime < 0 ? 1 : null) },
      syncFs: async () => {
        calls.push('drain');
        await mkdir(path.join(root, 'ndn/example/workspace/documents'), { recursive: true });
        await writeFile(path.join(root, 'ndn/example/workspace/documents/agenda.md'), '# agenda');
      },
    };
    const wksp = {
      proj: {
        get: async () => {
          calls.push('open');
          return proj;
        },
      },
      sosRequest: async () => {
        calls.push('refresh');
      },
    };
    const options = {
      proj: 'documents',
      timeout: 100,
      refresh: true,
      resultFile: path.join(root, 'result.json'),
    };
    try {
      await syncProject(wksp as never, options, root);
      assert.deepEqual(calls, ['open', 'refresh', 'drain']);
      assert.deepEqual(JSON.parse(await readFile(options.resultFile, 'utf8')), {
        status: 'complete',
        outputDir: path.join(root, 'ndn/example/workspace/documents'),
        files: ['agenda.md'],
        refresh: 'acknowledged',
      });
      await rm(options.resultFile);
      wksp.sosRequest = async () => {
        throw new Error('no peer');
      };
      const unavailable = await syncProject(wksp as never, options, root);
      assert.equal(unavailable.refresh, 'unacknowledged');
      assert.deepEqual(calls, ['open', 'refresh', 'drain', 'open', 'drain']);
      assert.equal(
        JSON.parse(await readFile(options.resultFile, 'utf8')).refresh,
        'unacknowledged',
      );
      await rm(options.resultFile);
      // A peer timeout is also best-effort, but still precedes the normal drain.
      wksp.sosRequest = async () => new Promise<void>(() => {});
      const timedOut = await syncProject(wksp as never, options, root);
      assert.equal(timedOut.refresh, 'unacknowledged');
      await rm(options.resultFile);
      const notRequested = await syncProject(wksp as never, { ...options, refresh: false }, root);
      assert.equal(notRequested.refresh, 'not-requested');
      await rm(options.resultFile);
      wksp.sosRequest = async () => {
        throw new Error('no peer');
      };
      // Even with an existing disk file, incomplete provider state must fail.
      proj.provider.needsSync = async () => 1;
      await assert.rejects(syncProject(wksp as never, options, root), /drain/);
      await assert.rejects(readFile(options.resultFile), /ENOENT/);
      proj.getFileList = () => [];
      await assert.rejects(syncProject(wksp as never, options, root), /drain/);
      await assert.rejects(readFile(options.resultFile), /ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
