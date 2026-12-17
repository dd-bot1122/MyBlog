'use strict';

/**
 * Topic hubs: /topics/ and /topics/<slug>/.
 *
 * The site mixes ~40 legacy C#/ASP.NET posts with the PostgreSQL / Rust work it now wants to be
 * known for. Each hub gathers one subject's posts (Chinese and English together) behind a short
 * answer-first summary, so search engines and AI assistants get one page that says what the
 * subject is and which posts cover it. Membership comes from `topic_hubs` in _config.yml via
 * lib/hubs.js, so a newly tagged post appears here on the next build.
 */

var hubsLib = require('../lib/hubs');
var html = require('../lib/html');

var esc = html.esc;

hexo.extend.generator.register('topic-hubs', function (locals) {
  var config = hexo.config;
  var hubs = config.topic_hubs || [];
  hubsLib.assertValidHubs(hubs);
  if (!hubs.length) return [];

  var siteUrl = (config.url || '').replace(/[/]$/, '');
  var assigned = hubsLib.assignHubs(locals.posts.toArray(), hubs);

  var routes = assigned
    .filter(function (entry) { return entry.posts.length; })
    .map(function (entry) { return hubRoute(entry, siteUrl); });

  hexo.log.info('[topic-hubs] ' + routes.length + ' hubs -> /topics/');
  routes.push(indexRoute(assigned, siteUrl));
  return routes;
});

/** The hub pages are lang=en; a Chinese post is marked so screen readers and search engines read it as Chinese. */
function listItem(post, siteUrl) {
  var isEnglish = String(post.lang || '').toLowerCase() === 'en';
  var desc = html.stripTags(post.description).trim();
  return '  <li' + (isEnglish ? '' : ' lang="zh-Hant-TW"') + '><a href="' + esc(siteUrl + '/' + post.slug + '/') + '">' + esc(post.title) + '</a> ' +
    '<small>[' + (isEnglish ? 'EN' : '中文') + ' · ' + (post.date ? post.date.format('YYYY-MM-DD') : '') + ']</small>' +
    (desc ? '<br>' + esc(desc) : '') + '</li>\n';
}

/** /en/ lists the English posts by theme; the hubs mix both languages. Each links to the other. */
function englishHubLink(siteUrl) {
  return '<p><small>Only want English posts? See the <a href="' + esc(siteUrl + '/en/') + '">English articles hub</a>.</small></p>\n';
}

function hubRoute(entry, siteUrl) {
  var hub = entry.hub;
  var url = siteUrl + '/topics/' + hub.slug + '/';
  var bySlug = Object.create(null);
  entry.posts.forEach(function (post) { bySlug[post.slug] = post; });

  var body = '<p>' + esc(hub.summary) + '</p>\n';
  if (hub.summary_zh) body += '<p lang="zh-Hant-TW">' + esc(hub.summary_zh) + '</p>\n';

  var start = (hub.start_here || []).map(function (slug) { return bySlug[slug]; }).filter(Boolean);
  if (start.length) {
    body += '<h2>Start here</h2>\n<ol>\n' +
      start.map(function (post) { return listItem(post, siteUrl); }).join('') + '</ol>\n';
  }

  body += '<h2>All posts (' + entry.posts.length + ')</h2>\n<ul>\n' +
    entry.posts.map(function (post) { return listItem(post, siteUrl); }).join('') + '</ul>\n';

  body += englishHubLink(siteUrl);

  body += '<script type="application/ld+json">' + html.jsonForScript({
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    'name': hub.title,
    'description': hub.summary,
    'url': url,
    'inLanguage': 'en',
    'mainEntity': {
      '@type': 'ItemList',
      'numberOfItems': entry.posts.length,
      'itemListElement': entry.posts.map(function (post, i) {
        return { '@type': 'ListItem', 'position': i + 1, 'url': siteUrl + '/' + post.slug + '/', 'name': post.title };
      })
    }
  }) + '</script>\n';

  return {
    path: 'topics/' + hub.slug + '/index.html',
    layout: ['page', 'post', 'index'],
    data: {
      title: hub.title,
      description: hub.description,
      keywords: hub.keywords || hub.title,
      lang: 'en',
      comments: false,
      content: body,
      __page: true
    }
  };
}

function indexRoute(assigned, siteUrl) {
  var populated = assigned.filter(function (entry) { return entry.posts.length; });

  var body = '<p>Each topic hub collects the long-form posts on one subject, Traditional Chinese and English ' +
    'together, behind a short summary and a suggested reading order.</p>\n';

  populated.forEach(function (entry) {
    body += '<h2><a href="' + esc(siteUrl + '/topics/' + entry.hub.slug + '/') + '">' + esc(entry.hub.title) + '</a></h2>\n' +
      '<p>' + esc(entry.hub.summary) + '</p>\n' +
      '<p><small>' + entry.posts.length + ' posts</small></p>\n';
  });

  body += englishHubLink(siteUrl);

  return {
    path: 'topics/index.html',
    layout: ['page', 'post', 'index'],
    data: {
      title: 'Topics',
      description: 'Topic hubs: ' + populated.map(function (entry) { return entry.hub.title; }).join('; ') + '.',
      keywords: 'PostgreSQL,Rust,pgrx,WAL,CDC,database-internals',
      lang: 'en',
      comments: false,
      content: body,
      __page: true
    }
  };
}
