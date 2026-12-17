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
  slug: 'pg', title: 'PG hub', title_zh: 'PG 專區', summary: 'About PG, in a few sentences.',
  description: 'About PG.', rules: [['PostgreSQL']]
}, extra);

// ---------------------------------------------------------------- generator

test('topic-hubs generator escapes post-supplied text in HTML and JSON-LD, skips noindex posts, tolerates untagged posts', () => {
  // Hub copy itself cannot carry markup (validateHubs rejects it); post titles and descriptions come from
  // front-matter and are not validated, so the generator must escape them.
  const hostileTitle = 'T </script><script>alert(1)</script> & y';
  const hexo = fakeHexo([hub({ start_here: ['in1'] })]);
  load('topic-hubs.js', hexo);

  const posts = [
    gpost('in1', ['PostgreSQL'], { title: hostileTitle, description: '<b>bold</b> & "quoted"' }),
    gpost('in2', ['PostgreSQL']), gpost('in3', ['PostgreSQL']),
    gpost('reprint', ['PostgreSQL'], { robots: 'noindex, follow' }),
    { slug: 'untagged', title: 'Untagged', date: day('2026-01-01') }
  ];
  const routes = hexo.generators['topic-hubs']({ posts: { toArray: () => posts } });
  const page = routes.find((r) => r.path === 'topics/pg/index.html');
  assert.ok(page, 'hub page generated');

  const body = page.data.content;
  assert.ok(!body.includes('<script>alert(1)'), 'a post title must not inject a script element');
  assert.ok(body.includes('T &lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; y'), 'the title is entity-escaped');
  assert.ok(body.includes('bold &amp; &quot;quoted&quot;'), 'tags are stripped from the description, the rest is escaped');
  assert.ok(!body.includes('reprint'), 'noindex post is not listed');
  assert.ok(!body.includes('untagged'), 'untagged post is not listed');
  assert.equal(body.split('</script>').length - 1, 1, 'only the JSON-LD block closes a script');

  const ld = JSON.parse(body.match(/<script type="application[/]ld[+]json">([^<]*)<[/]script>/)[1]);
  assert.ok(ld.mainEntity.itemListElement.some((item) => item.name === hostileTitle), 'JSON-LD round-trips the original title');
  assert.equal(ld.mainEntity.numberOfItems, 3);
});


test('topic-hubs generator: the meta description is the short description, not a second copy of the summary', () => {
  const hexo = fakeHexo([hub()]);
  load('topic-hubs.js', hexo);
  const posts = [1, 2, 3].map((n) => gpost('p' + n, ['PostgreSQL']));
  const routes = hexo.generators['topic-hubs']({ posts: { toArray: () => posts } });
  const page = routes.find((r) => r.path === 'topics/pg/index.html');
  assert.equal(page.data.description, 'About PG.');
  assert.notEqual(page.data.description, 'About PG, in a few sentences.');
  const index = routes.find((r) => r.path === 'topics/index.html');
  assert.ok(index.data.description.length <= 200, 'the index description stays within what NexT keeps');
});

test('topic-hubs generator: Chinese posts are marked lang=zh-Hant-TW on an English page, and /en/ is linked', () => {
  const hexo = fakeHexo([hub()]);
  load('topic-hubs.js', hexo);
  const posts = [gpost('en1', ['PostgreSQL']), gpost('zh1', ['PostgreSQL'], { lang: 'zh-tw' }), gpost('en2', ['PostgreSQL'])];
  const routes = hexo.generators['topic-hubs']({ posts: { toArray: () => posts } });
  const body = routes.find((r) => r.path === 'topics/pg/index.html').data.content;
  const items = body.split('<li').slice(1).map((li) => li.split('</li>')[0]);
  const zh = items.filter((li) => li.includes('Title zh1'));
  const en = items.filter((li) => li.includes('Title en1'));
  assert.equal(zh.length, 1);
  assert.match(zh[0], /^ lang="zh-Hant-TW">/);
  assert.ok(!/^ lang=/.test(en[0]), 'English items carry no lang attribute');
  assert.ok(body.includes('href="https://example.test/en/"'), 'hub page links to the English hub');
  const index = routes.find((r) => r.path === 'topics/index.html').data.content;
  assert.ok(index.includes('href="https://example.test/en/"'), 'topics index links to the English hub');
});

test('topic-hubs generator refuses a malformed topic_hubs with one readable error', () => {
  const hexo = fakeHexo([hub({ rules: ['PostgreSQL'], description: undefined })]);
  load('topic-hubs.js', hexo);
  assert.throws(
    () => hexo.generators['topic-hubs']({ posts: { toArray: () => [] } }),
    (err) => /topic_hubs in _config.yml is invalid/.test(err.message) && /rules must be/.test(err.message) && /description is required/.test(err.message)
  );
});

// ------------------------------------------------------------------ backlink

test('topic-hub-links adds the hub link to the rendered page of an indexable member, just above the post footer', () => {
  const hexo = fakeHexo([hub()]);
  load('topic-hub-links.js', hexo);
  const render = hexo.filters['after_render:html'];
  const html = '<article><div class="post-body">body</div><footer class="post-footer"><div class="post-tags"></div></footer></article>';
  const page = (extra) => ({ page: Object.assign({ layout: 'post', slug: 's', lang: 'en', tags: [{ name: 'PostgreSQL' }] }, extra) });

  const out = render(html, page());
  assert.match(out, /<aside class="topic-hub-link"><p>Topic hub: <a href="https:[/][/]example.test[/]topics[/]pg[/]">PG hub<[/]a><[/]p><[/]aside>\n<footer class="post-footer"/);
  assert.ok(out.indexOf('topic-hub-link') > out.indexOf('post-body'), 'the link comes after the body');
  assert.match(render(html, page({ lang: 'zh-tw' })), /主題專區: <a href="[^"]*">PG 專區<[/]a>/);

  assert.equal(render(html, page({ layout: 'page' })), html, 'pages are untouched');
  assert.equal(render(html, page({ layout: 'index' })), html, 'listing pages are untouched');
  assert.equal(render(html, page({ robots: 'noindex, follow' })), html, 'noindex posts get no link');
  assert.equal(render(html, page({ tags: [] })), html, 'posts in no hub get no link');
  assert.equal(render(html, page({ tags: undefined })), html, 'posts without tags do not throw');
  assert.equal(render('<article>no footer</article>', page()), '<article>no footer</article>',
    'without the footer marker nothing is inserted (the lint then reports the missing link)');
});

test('topic-hub-links leaves post content alone, so atom.xml, the Planet feed and search.xml stay clean', () => {
  const hexo = fakeHexo([hub()]);
  load('topic-hub-links.js', hexo);
  assert.equal(hexo.filters.after_post_render, undefined, 'no content-level hook is registered');
});

test('topic-hub-links never throws on a malformed topic_hubs (a throw in after_render:html leaves an empty page and exit code 0)', () => {
  const hexo = fakeHexo([hub({ rules: 'PostgreSQL' })]);
  load('topic-hub-links.js', hexo);
  const html = '<footer class="post-footer"></footer>';
  const page = { page: { layout: 'post', slug: 's', lang: 'en', tags: [{ name: 'PostgreSQL' }] } };
  assert.equal(hexo.filters['after_render:html'](html, page), html, 'the page is returned unchanged; the generator and the lint report the config');
});

// ------------------------------------------------------------------- /en/ hub

test('en-index links to the topic hubs when they are configured, and not otherwise', () => {
  const posts = { filter: (fn) => { const kept = [gpost('e1', ['PostgreSQL'], { title: 'A WAL post' })].filter(fn); return { sort: () => kept }; } };
  const run = (hubs) => {
    const hexo = fakeHexo(hubs);
    load('en-index.js', hexo);
    return hexo.generators['en-index']({ posts: posts });
  };
  const withHubs = run([hub()]).data.content;
  assert.ok(withHubs.includes('href="https://example.test/topics/"'));
  assert.ok(withHubs.includes('href="https://example.test/topics/pg/"'));
  assert.ok(!run([]).data.content.includes('/topics/'));
});

// -------------------------------------------------------------------- sitemap

test('sitemap template lists /topics/ URLs only when topic_hubs has hubs (an empty list is not enough)', () => {
  const template = require('hexo-generator-sitemap/lib/template');
  const render = (hubs) => {
    const config = {
      url: 'https://example.test/',
      sitemap: { path: 'sitemap.xml', template: path.join(__dirname, '..', 'sitemap-template.xml') },
      topic_hubs: hubs
    };
    return template(config)[0].data.render({ config: config, posts: [], tags: [], categories: [] });
  };
  const topicUrls = (xml) => [...xml.matchAll(/<loc>([^<]*)<[/]loc>/g)].map((m) => m[1]).filter((u) => u.includes('/topics/'));

  assert.equal(topicUrls(render([])).length, 0, 'topic_hubs: [] must not leave dead URLs in the sitemap');
  assert.equal(topicUrls(render(undefined)).length, 0, 'no topic_hubs at all');
  assert.equal(
    topicUrls(render([{ slug: 'a' }, { slug: 'b' }])).join(' '),
    'https://example.test/topics/ https://example.test/topics/a/ https://example.test/topics/b/'
  );
});

// ---------------------------------------------------------------------- lint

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

const lintHubs = (hubs, posts) => {
  const hexo = fakeHexo(hubs, {
    route: { list: () => ['topics/index.html'].concat(hubs.map((h) => 'topics/' + h.slug + '/index.html')) },
    locals: { get: () => ({ toArray: () => posts }) }
  });
  const xml = ['/topics/'].concat(hubs.map((h) => '/topics/' + h.slug + '/'))
    .map((u) => '<loc>https://example.test' + u + '</loc>').join('');
  return Array.from(load('lint-seo.js', hexo).checkTopicHubs(hexo, xml));
};
const members = (n) => Array.from({ length: n }, (_, i) => gpost('p' + (i + 1), ['PostgreSQL']));

test('lint: a malformed topic_hubs is reported as a readable list instead of throwing', () => {
  const problems = lintHubs([hub({ rules: ['PostgreSQL'], exclude: 'p1' })], members(3));
  assert.equal(problems.length, 2, problems.join(' | '));
  assert.match(problems.join('\n'), /rules must be/);
  assert.match(problems.join('\n'), /exclude must be a list/);
});

test('lint: hub copy may not contain < > & because NexT prints title and description unescaped', () => {
  assert.equal(lintHubs([hub()], members(3)).length, 0, 'a clean hub passes');
  ['title', 'title_zh', 'summary', 'summary_zh', 'keywords', 'description'].forEach((field) => {
    ['a<b', 'a>b', 'Tom & Jerry'].forEach((bad) => {
      const problems = lintHubs([hub({ [field]: bad })], members(3));
      assert.equal(problems.length, 1, field + ' = ' + bad + ' -> ' + problems.join(' | '));
      assert.match(problems[0], /must not contain/);
    });
  });
});

test('lint: an exclude that matches none of the hub rules is reported, because it would do nothing', () => {
  const posts = members(4).concat([gpost('rust-only', ['Rust'])]);
  assert.equal(lintHubs([hub({ exclude: ['p1'] })], posts).length, 0, 'an exclude that removes a member is fine');
  const problems = lintHubs([hub({ exclude: ['rust-only'] })], posts);
  assert.equal(problems.length, 1, problems.join(' | '));
  assert.match(problems[0], /exclude "rust-only" matches none of the rules of this hub/);
});

test('lint: the menu and llms.txt must follow topic_hubs (listed when configured, absent when not)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-src-'));
  try {
    const wiring = (hubs, menu, llms) => {
      fs.writeFileSync(path.join(dir, 'llms.txt'), llms);
      const hexo = fakeHexo(hubs, { source_dir: dir, theme: { config: { menu: menu } } });
      return Array.from(load('lint-seo.js', hexo).checkTopicHubWiring(hexo));
    };
    const llmsOk = 'x https://example.test/topics/ y https://example.test/topics/pg/ z';
    const menuOk = { Topics: '/topics/ || bookmark' };

    assert.equal(wiring([hub()], menuOk, llmsOk).length, 0);
    assert.match(wiring([hub()], {}, llmsOk).join('\n'), /menu/);
    assert.match(wiring([hub()], menuOk, 'https://example.test/topics/').join('\n'), /llms\.txt.*topics\/pg\//);
    assert.match(wiring([], menuOk, 'nothing').join('\n'), /menu/);
    assert.match(wiring([], {}, llmsOk).join('\n'), /llms\.txt/);
    assert.equal(wiring([], {}, 'nothing about hubs').length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lint: the hub link must not appear on a page that is not a hub member (listing pages, other posts, stale output)', () => {
  const lint = load('lint-seo.js', fakeHexo([hub()]));
  const withLink = '<html><aside class="topic-hub-link"><p>x</p></aside></html>';
  const stray = Array.from(lint.checkRenderedPage('index.html', withLink, undefined, false));
  assert.equal(stray.length, 1, stray.join(' | '));
  assert.match(stray[0], /index\.html.*topic-hub link.*not a hub member/);
  assert.equal(Array.from(lint.checkRenderedPage('a/index.html', withLink, undefined, true)).length, 0, 'members may carry it');
  assert.equal(Array.from(lint.checkRenderedPage('index.html', '<html></html>', undefined, false)).length, 0);
});
