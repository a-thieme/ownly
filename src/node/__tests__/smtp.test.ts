import test from 'node:test';
import assert from 'node:assert/strict';
import { SMTPServer } from 'smtp-server';

export async function smtpFixture(reject = false) {
  const messages: string[] = [];
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS', 'AUTH'],
    onRcptTo(_address, _session, done) {
      done(reject ? new Error('recipient rejected') : undefined);
    },
    onData(stream, _session, done) {
      let text = '';
      stream.on('data', (chunk) => {
        text += chunk.toString();
      });
      stream.on('end', () => {
        messages.push(text);
        done();
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.server.address() as { port: number }).port;
  return {
    messages,
    smtp: { host: '127.0.0.1', port, security: 'plain' as const },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Nodemailer delivers HTML/text through a real local SMTP socket', async () => {
  const fixture = await smtpFixture();
  try {
    const api = await import('../agenda-sending');
    assert.equal(typeof api.sendAgenda, 'function');
    const result = await api.sendAgenda('# Agenda\n\nhello', {
      from: 'from@example.test',
      to: ['to@example.test'],
      subject: 'Agenda',
      smtp: fixture.smtp,
    });
    assert.equal(result.status, 'sent');
    assert.equal(fixture.messages.length, 1);
    assert.match(fixture.messages[0]!, /Content-Type: multipart\/alternative/);
    assert.doesNotMatch(fixture.messages[0]!, /Sent via Ownly/);
  } finally {
    await fixture.close();
  }
});

test('SMTP rejection propagates as failure without exposing server text', async () => {
  const fixture = await smtpFixture(true);
  try {
    const api = await import('../agenda-sending');
    assert.equal(typeof api.sendAgenda, 'function');
    await assert.rejects(
      api.sendAgenda('hello', {
        from: 'from@example.test',
        to: ['to@example.test'],
        subject: 'Agenda',
        smtp: fixture.smtp,
      }),
      /^Error: SMTP delivery failed/,
    );
    assert.equal(fixture.messages.length, 0);
  } finally {
    await fixture.close();
  }
});
