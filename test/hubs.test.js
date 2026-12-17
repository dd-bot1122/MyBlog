'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assignHubs, hubFor, validateHubs, assertValidHubs, matchesRules } = require('../lib/hubs');
const { esc, jsonForScript } = require('../lib/html');

const hubs = [
  { slug: 'wal', rules: [['WAL'], ['logical-replication']], exclude: ['sqlite-wal-notes'] },
  { slug: 'pgrx', rules: [['pgrx'], ['Rust', 'PostgreSQL']] },
  { slug: 'internals', rules: [['PostgreSQL']] }
];

const post = (slug, tags, extra) =>
  Object.assign({ slug: slug, tags: tags, date: new Date('2026-01-01') }, extra);

const slugsOf = (assigned, hubSlug) =>
  assigned.find((e) => e.hub.slug === hubSlug).posts.map((p) => p.slug);

test('a post joins only the first hub whose rules match', () => {
  const assigned = assignHubs([post('a', ['WAL', 'pgrx', 'PostgreSQL'])], hubs);
  assert.deepEqual(slugsOf(assigned, 'wal'), ['a']);
  assert.deepEqual(slugsOf(assigned, 'pgrx'), []);
  assert.deepEqual(slugsOf(assigned, 'internals'), []);
});

test('a rule with two tags needs both, and tags compare case-insensitively', () => {
  const assigned = assignHubs([post('only-rust', ['Rust']), post('both', ['rust', 'POSTGRESQL'])], hubs);
  assert.deepEqual(slugsOf(assigned, 'pgrx'), ['both']);
  assert.deepEqual(slugsOf(assigned, 'internals'), []);
  assert.equal(hubFor(post('only-rust', ['Rust']), hubs), null);
});

test('exclude beats a matching rule and the post falls through to later hubs', () => {
  const assigned = assignHubs([post('sqlite-wal-notes', ['WAL', 'PostgreSQL'])], hubs);
  assert.deepEqual(slugsOf(assigned, 'wal'), []);
  assert.deepEqual(slugsOf(assigned, 'internals'), ['sqlite-wal-notes']);
});

test('noindex posts are never assigned (the 30 iThome reprints carry robots: noindex, follow)', () => {
  const reprint = post('reprint', ['PostgreSQL'], { robots: 'noindex, follow' });
  assert.equal(hubFor(reprint, hubs), null);
  assert.ok(assignHubs([reprint], hubs).every((e) => e.posts.length === 0));
});

test('accepts Hexo-style tag objects, and a post with no tags is simply in no hub', () => {
  const hexoish = post('h', [{ name: 'pgrx' }]);
  const untagged = { slug: 'u', date: new Date('2026-01-01') };
  const assigned = assignHubs([hexoish, untagged], hubs);
  assert.deepEqual(slugsOf(assigned, 'pgrx'), ['h']);
  assert.equal(hubFor(untagged, hubs), null);
});

test('hubFor needs only the post itself (the render-phase filter has no complete post list)', () => {
  assert.equal(hubFor(post('a', ['WAL', 'pgrx']), hubs).slug, 'wal');
  assert.equal(hubFor(post('b', ['pgrx']), hubs).slug, 'pgrx');
  assert.equal(hubFor(post('sqlite-wal-notes', ['WAL']), hubs), null);
});

test('members are listed newest first', () => {
  const old = post('old', ['PostgreSQL'], { date: new Date('2021-01-01') });
  const fresh = post('fresh', ['PostgreSQL'], { date: new Date('2026-06-01') });
  assert.deepEqual(slugsOf(assignHubs([old, fresh], hubs), 'internals'), ['fresh', 'old']);
});

test('jsonForScript output parses back to exactly the original value', () => {
  const value = { a: '</script><b>&"x"', list: ['<', '<<'] };
  assert.deepEqual(JSON.parse(jsonForScript(value)), value);
});

test('a rule with no tags never matches (an empty rule would otherwise match every post)', () => {
  assert.equal(hubFor(post('any', ['PostgreSQL']), [{ slug: 'x', rules: [[]] }]), null);
});

const validHub = (extra) => Object.assign({
  slug: 'wal-cdc', title: 'WAL and CDC', summary: 'A summary.', description: 'A short description.',
  rules: [['WAL'], ['Rust', 'PostgreSQL']]
}, extra);

test('validateHubs: no config and a well-formed config are both fine', () => {
  assert.deepEqual(validateHubs(undefined), []);
  assert.deepEqual(validateHubs([]), []);
  assert.deepEqual(validateHubs([validHub({ title_zh: '中文', exclude: ['a'], start_here: ['b'], keywords: 'k' })]), []);
});

test('validateHubs: every malformed shape yields one message naming the field', () => {
  const cases = [
    [{ not: 'a list' }, /must be a list/],
    [['not a mapping'], /must be a mapping/],
    [[validHub({ slug: 'Bad Slug' })], /slug must be/],
    [[validHub(), validHub()], /duplicate slug/],
    [[validHub({ title: '' })], /title is required/],
    [[validHub({ summary: undefined })], /summary is required/],
    [[validHub({ description: undefined })], /description is required/],
    [[validHub({ description: 'x'.repeat(161) })], /description is 161 characters/],
    [[validHub({ rules: ['WAL'] })], /rules must be/],
    [[validHub({ rules: [] })], /rules must be/],
    [[validHub({ rules: [[]] })], /rules must be/],
    [[validHub({ exclude: 'a-slug' })], /exclude must be a list/],
    [[validHub({ start_here: [1] })], /start_here must be a list/],
    [[validHub({ title: 'a<b' })], /title must not contain/],
    [[validHub({ description: 'a & b' })], /description must not contain/],
    [[validHub({ keywords: 'a>b' })], /keywords must not contain/]
  ];
  cases.forEach(([config, pattern]) => {
    const problems = validateHubs(config);
    assert.equal(problems.length, 1, JSON.stringify(config) + ' -> ' + problems.join(' | '));
    assert.match(problems[0], pattern);
  });
});

test('assertValidHubs throws one error that lists every problem', () => {
  assert.doesNotThrow(() => assertValidHubs([validHub()]));
  assert.throws(
    () => assertValidHubs([validHub({ slug: 'Bad', rules: [] })]),
    (err) => /topic_hubs in _config.yml is invalid/.test(err.message) && /slug must be/.test(err.message) && /rules must be/.test(err.message)
  );
});

test('matchesRules ignores exclude, so a lint can tell whether an exclude does anything', () => {
  const h = { slug: 'x', rules: [['WAL']], exclude: ['p'] };
  assert.equal(matchesRules(post('p', ['WAL']), h), true);
  assert.equal(hubFor(post('p', ['WAL']), [h]), null);
  assert.equal(matchesRules(post('q', ['Rust']), h), false);
});

test('esc and jsonForScript neutralise markup in hub copy', () => {
  assert.equal(esc('pg_stat_statements & "EXPLAIN" <b>'), 'pg_stat_statements &amp; &quot;EXPLAIN&quot; &lt;b&gt;');
  assert.ok(!jsonForScript({ a: '</script><script>x' }).includes('</script>'));
});
