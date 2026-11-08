import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SMTPServer } from 'smtp-server';

test('rejects unsafe or invalid configuration before fetching', async () => {
  const api = await import('../email-agent');
  let called = false;
  const base = {
    OWNLY_WORKSPACE: '/ndn/example/workspace',
    OWNLY_PROJECT: 'documents',
    OWNLY_STATE_DIR: '/unused',
    AGENDA_PATH: 'agenda.md',
    SMTP_HOST: 'smtp.example.test',
    EMAIL_FROM: 'from@example.test',
    EMAIL_TO: 'to@example.test',
  };
  for (const overrides of [
    { SMTP_SECURITY: 'typo' },
    { SMTP_SECURITY: 'plain' },
    { SMTP_PORT: 'NaN' },
    { OWNLY_TIMEOUT_MS: '0' },
    { OWNLY_TIMEOUT_MS: 'NaN' },
    { EMAIL_TO: 'invalid' },
    { EMAIL_TO: 'to@example.test,to@example.test' },
    { EMAIL_TO: 'to@example.test,TO@example.test' },
    { EMAIL_SUBJECT: 'subject\r\nInjected: yes' },
    { SMTP_USER: 'user-without-pass' },
    { AGENDA_PATH: '../agenda.md' },
  ]) {
    await assert.rejects(
      api.runEmailAgent(
        [],
        { ...base, ...overrides },
        {
          fetch: async () => {
            called = true;
            throw new Error('fetch called');
          },
        },
      ),
      /Invalid|required|Missing|plaintext/i,
    );
  }
  assert.equal(called, false);
});

for (const [target, refresh] of ['source', 'bundle'].flatMap((target) =>
  ['acknowledged', 'unacknowledged', 'not-requested'].map((refresh) => [target, refresh] as const),
)) {
  // Only Ownly I/O is replaced. Real selection/rendering/SMTP run end-to-end.
  test(`normal ${target} orchestration fetches and sends with ${refresh} refresh`, async () => {
    const api =
      target === 'source'
        ? await import('../email-agent')
        : await import(new URL('../../../dist/email/email-agent.js', import.meta.url).href);
    assert.ok(api, 'email-agent implementation must exist');
    const dir = await mkdtemp(join(tmpdir(), 'agenda-test-'));
    const agenda = join(dir, 'agenda.md');
    await writeFile(agenda, '# Agenda\n\n## 2026-10-16\ncurrent\n\n## 2026-10-02\nstale\n');
    const messages: string[] = [];
    const smtp = new SMTPServer({
      authOptional: true,
      disabledCommands: ['STARTTLS', 'AUTH'],
      onData(stream, _session, done) {
        let text = '';
        stream.on('data', (c) => {
          text += c;
        });
        stream.on('end', () => {
          messages.push(text);
          done();
        });
      },
    });
    await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
    const env = {
      OWNLY_WORKSPACE: '/ndn/example/workspace',
      OWNLY_PROJECT: 'documents',
      OWNLY_STATE_DIR: dir,
      AGENDA_PATH: 'agenda.md',
      AGENDA_TIMEZONE: 'America/Los_Angeles',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String((smtp.server.address() as { port: number }).port),
      SMTP_SECURITY: 'plain',
      EMAIL_FROM: 'from@example.test',
      EMAIL_TO: 'to@example.test',
      EMAIL_SUBJECT: 'Agenda',
    };
    let fetched = 0;
    const fetch = async () => {
      fetched++;
      return { status: 'complete', outputDir: dir, files: ['agenda.md'], refresh };
    };
    try {
      const result = await api.runEmailAgent([], env, {
        fetch,
        now: new Date('2026-10-16T12:00:00Z'),
      });
      assert.equal(fetched, 1);
      assert.equal(result.status, 'sent');
      assert.equal(result.refresh, refresh);
      assert.equal(result.outputPath, agenda);
      assert.deepEqual(result.dates, ['2026-10-16']);
      assert.equal(messages.length, 1);
      assert.match(messages[0]!, /current/);
      assert.doesNotMatch(messages[0]!, /stale/);
      const dry = await api.runEmailAgent(['--dry-run'], env, { fetch });
      assert.equal(dry.status, 'dry-run');
      assert.equal(dry.refresh, refresh);
      assert.equal(messages.length, 1);
      await assert.rejects(
        api.runEmailAgent([], env, {
          fetch: async () => {
            throw new Error('fetch failed');
          },
        }),
        /fetch failed/,
      );
      for (const bad of [
        { status: 'empty', outputDir: dir, files: ['agenda.md'], refresh },
        { status: 'complete', outputDir: dir, files: [], refresh },
        { status: 'complete', outputDir: dir, files: ['agenda.md'], refresh: 'none' },
      ])
        await assert.rejects(
          api.runEmailAgent([], env, { fetch: async () => bad }),
          /export|agenda|refresh/i,
        );
      await writeFile(agenda, '   ');
      await assert.rejects(api.runEmailAgent([], env, { fetch }), /Agenda is empty/);
      assert.equal(
        messages.length,
        1,
        'no cached send after failed fetch/contract or empty agenda',
      );
    } finally {
      await new Promise<void>((resolve) => smtp.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}
