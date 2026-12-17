'use strict';

// Pins the behaviour of the Hexo-facing scripts without a full build: each script is loaded into a
// vm context with a fake `hexo`, exactly as Hexo's plugin loader would run it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const SCRIPTS = path.join(__dirname, '..', 'scripts');

function load(script, hexo) {
  const sandbox = {
    hexo: hexo,
    console: console,
    require: (id) => require(id.startsWith('.') ? path.resolve(SCRIPTS, id) : id)
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(SCRIPTS, script), 'utf8'), sandbox, { filename: script });
  return sandbox;
}

function fakeHexo(topicHubs, extra) {
  const hexo = {
    config: { url: 'https://example.test/', topic_hubs: topicHubs },
    generators: {},
    filters: {},
    extend: {
      generator: { register: (name, fn) => { hexo.generators[name] = fn; } },
      filter: { register: (name, fn) => { hexo.filters[name] = fn; } }
    },
    log: { info() {}, warn() {} }
  };
  return Object.assign(hexo, extra);
}

const day = (iso) => ({ valueOf: () => +new Date(iso), format: () => iso });
const gpost = (slug, tags, extra) => Object.assign({
  slug: slug, title: 'Title ' + slug, description: 'desc', lang: 'en',
  tags: tags.map((name) => ({ name: name })), date: day('2026-01-01')
}, extra);
const hub = (extra) => Object.assign({
  slug: 'pg', title: 'PG hub', title_zh: 'PG 專區', summary: 'About PG.', rules: [['PostgreSQL']]
}, extra);

test('topic-hubs generator escapes hub copy in HTML and JSON-LD, skips noindex posts, tolerates untagged posts', () => {
  const hostile = hub({ summary: 'x</script><script>alert(1)</script> & y', start_here: ['in1'] });
  const hexo = fakeHexo([hostile]);
  load('topic-hubs.js', hexo);

  const posts = [
    gpost('in1', ['PostgreSQL']), gpost('in2', ['PostgreSQL']), gpost('in3', ['PostgreSQL']),
    gpost('reprint', ['PostgreSQL'], { robots: 'noindex, follow' }),
    { slug: 'untagged', title: 'Untagged', date: day('2026-01-01') }
  ];
  const routes = hexo.generators['topic-hubs']({ posts: { toArray: () => posts } });
  const page = routes.find((r) => r.path === 'topics/pg/index.html');
  assert.ok(page, 'hub page generated');

  const body = page.data.content;
  assert.ok(!body.includes('<script>alert(1)'), 'summary must not inject a script element');
  assert.ok(body.includes('x&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; y'), 'summary is entity-escaped');
  assert.ok(!body.includes('reprint'), 'noindex post is not listed');
  assert.ok(!body.includes('untagged'), 'untagged post is not listed');
  assert.equal(body.split('</script>').length - 1, 1, 'only the JSON-LD block closes a script');

  const ld = JSON.parse(body.match(/<script type="application[/]ld[+]json">([^<]*)<[/]script>/)[1]);
  assert.equal(ld.description, hostile.summary, 'JSON-LD round-trips the original summary');
  assert.equal(ld.mainEntity.numberOfItems, 3);
});

test('topic-hub-links filter appends a hub link only to indexable post-layout members', () => {
  const hexo = fakeHexo([hub()]);
  load('topic-hub-links.js', hexo);
  const run = (data) => hexo.filters.after_post_render(Object.assign({
    layout: 'post', slug: 's', lang: 'en', content: '<p>x</p>', tags: [{ name: 'PostgreSQL' }]
  }, data)).content;

  assert.match(run({}), /<aside class="topic-hub-link"><p>Topic hub: <a href="https:[/][/]example.test[/]topics[/]pg[/]">PG hub<[/]a>/);
  assert.match(run({ lang: 'zh-tw' }), /主題專區: <a href="[^"]*">PG 專區<[/]a>/);
  assert.equal(run({ layout: 'page' }), '<p>x</p>', 'pages are untouched');
  assert.equal(run({ robots: 'noindex, follow' }), '<p>x</p>', 'noindex posts get no link');
  assert.equal(run({ tags: [] }), '<p>x</p>', 'posts in no hub get no link');
  assert.equal(run({ tags: undefined }), '<p>x</p>', 'posts without tags do not throw');
});

test('lint: an in-body link to /topics/ or to a hub is not a dead link', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-posts-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.md'),
      'See [hub](/topics/rust-pgrx-extensions/) and [all](/topics/) and [gone](/no-such-post/).\n');
    const hexo = fakeHexo([], { locals: { get: () => [] } });
    const problems = Array.from(load('lint-seo.js', hexo).checkInternalLinks(hexo, dir));
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], /no-such-post/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lint: hub copy may not contain < > & because NexT prints title and description unescaped', () => {
  const posts = [1, 2, 3].map((n) => gpost('p' + n, ['PostgreSQL']));
  const check = (overrides) => {
    const hexo = fakeHexo([hub(overrides)], {
      route: { list: () => ['topics/index.html', 'topics/pg/index.html'] },
      locals: { get: () => ({ toArray: () => posts }) }
    });
    const xml = '<loc>https://example.test/topics/</loc><loc>https://example.test/topics/pg/</loc>';
    return Array.from(load('lint-seo.js', hexo).checkTopicHubs(hexo, xml));
  };

  assert.equal(check({}).length, 0, 'a clean hub passes');
  ['title', 'title_zh', 'summary', 'summary_zh', 'keywords'].forEach((field) => {
    ['a<b', 'a>b', 'Tom & Jerry'].forEach((bad) => {
      const problems = check({ [field]: bad });
      assert.equal(problems.length, 1, field + ' = ' + bad + ' -> ' + problems.join(' | '));
      assert.match(problems[0], /must not contain/);
    });
  });
});
