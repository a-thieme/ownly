import test from 'node:test';
import assert from 'node:assert/strict';

// Dynamic import makes a missing implementation an explicit failing behavior.
const load = () => import('../agenda-sending');

test('ignores dated headings inside fenced examples and preserves undated documents', async () => {
  const { selectAgenda } = await load();
  const md =
    '# Agenda\n\n```md\n## 2099-01-01\nexample only\n```\n\n## 2026-10-16\ncurrent\n\n## 2026-10-02\nold';
  const result = selectAgenda(md, '2026-10-16');
  assert.deepEqual(result.dates, ['2026-10-16']);
  assert.match(result.markdown, /example only/);
  const undated = '# Agenda\n\nNo dates.\n';
  assert.equal(selectAgenda(undated, '2026-10-16').markdown, undated);
});

test('stale fallback takes two newest calendar dates even in unsorted documents', async () => {
  const { selectAgenda } = await load();
  const result = selectAgenda(
    '# Agenda\n\n## 2026-01-01\noldest\n\n## 2026-03-01\nnewest\n\n## 2026-02-01\nsecond\n',
    '2026-10-16',
  );
  assert.equal(result.staleFallback, true);
  assert.deepEqual(result.dates, ['2026-03-01', '2026-02-01']);
  assert.doesNotMatch(result.markdown, /oldest/);
});
test('calendar dates use configured timezone and include Monday cutoff without UTC shifting', async () => {
  const api = await load();
  assert.equal(typeof api.calendarDate, 'function');
  assert.equal(
    api.calendarDate(new Date('2026-10-12T00:30:00Z'), 'America/Los_Angeles'),
    '2026-10-11',
  );
  assert.equal(api.calendarDate(new Date('2026-10-12T00:30:00Z'), 'Asia/Tokyo'), '2026-10-12');
  assert.deepEqual(
    api.selectAgenda('## 2026-10-05\nMonday\n\n## 2026-10-04\nSunday', '2026-10-12').dates,
    ['2026-10-05'],
  );
  assert.throws(() => api.selectAgenda('## 2026-02-30\ninvalid', '2026-10-12'), /Invalid/);
});

test('preserves the weekly-call reminder, Zoom link and Pacific schedule', async () => {
  const { renderAgenda } = await load();
  const body = renderAgenda('# Agenda');
  assert.match(body, /This is a reminder of the upcoming NDN call using Zoom/);
  assert.match(
    body,
    /https:\/\/arizona\.zoom\.us\/j\/82909523174\?pwd=bEc2VXk4M3ZrdC95SGlxUHVzRVFyUT09/,
  );
  assert.match(body, /every Friday 09:00-11:00 Pacific Time/);
});

test('renders safe HTML without a footer or bottom rule', async () => {
  const api = await load();
  assert.equal(typeof api.renderAgenda, 'function');
  const body = api.renderAgenda(
    '# Agenda\n\n## 2026-10-16\n* hello **world**\n\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert%281%29)\n[good](https://example.org)',
  );
  assert.match(body, /<h2>2026-10-16<\/h2>/);
  assert.match(body, /<strong>world<\/strong>/);
  assert.doesNotMatch(body, /Sent via Ownly|<footer/);
  assert.match(body, /<\/main><\/body><\/html>$/);
  assert.match(body, /href="https:\/\/example.org"/);
  assert.doesNotMatch(body, /<script|onerror|javascript:|listinfo\/|Nfd-dev mailing list/i);
});

test('keeps preamble, previous/current/future weeks in document order', async () => {
  const api = await load().catch(() => null);
  assert.ok(api, 'agenda-sending implementation must exist');
  const md =
    '# Agenda\n\n## 2026-11-20\nfuture\n\n## 2026-10-16\ncurrent\n## Notes\nnotes\n\n## 2026-10-09\nprevious\n\n## 2026-10-02\nold\n';
  const result = api.selectAgenda(md, '2026-10-16');
  assert.deepEqual(result.dates, ['2026-11-20', '2026-10-16', '2026-10-09']);
  assert.match(result.markdown, /^# Agenda/);
  assert.match(result.markdown, /## Notes\nnotes/);
  assert.doesNotMatch(result.markdown, /\nold/);
  assert.equal(result.staleFallback, false);
});
