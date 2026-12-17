'use strict';

/**
 * Adds a "topic hub" link to the rendered HTML of every post that belongs to a hub (see lib/hubs.js).
 *
 * It is done on the finished page (after_render:html), not on the post content, for two reasons:
 *   - the content also feeds atom.xml, planet-postgresql/atom.xml and search.xml, where an extra
 *     "topic hub" line would end up in feed excerpts and search results;
 *   - rendered content is cached in db.json, so a content-level link goes stale whenever the hub
 *     rules change, while page HTML is rebuilt on every generate.
 *
 * The link is inserted just above NexT's post footer (the tags). If NexT's markup ever changes and
 * that marker disappears nothing is inserted, and scripts/lint-seo.js fails the build with
 * "missing backlink" rather than shipping hub members that silently lost their link.
 *
 * A post's hub depends only on the post itself (its tags) and the config, never on a site-wide post
 * list: see hubFor() in lib/hubs.js.
 */

var hubsLib = require('../lib/hubs');
var esc = require('../lib/html').esc;

var MARKER = '<footer class="post-footer"';

hexo.extend.filter.register('after_render:html', function (str, data) {
  var page = (data && data.page) || data || {};
  if (page.layout !== 'post') return str;

  var hubs = hexo.config.topic_hubs || [];
  // Never throw here: an exception in an after_render:html filter only logs "Render HTML failed", leaves
  // an empty page and exits 0. A malformed topic_hubs is reported (and the build stopped) by the
  // topic-hubs generator and by scripts/lint-seo.js, so just leave the page alone.
  if (hubsLib.validateHubs(hubs).length) return str;

  var hub = hubsLib.hubFor(page, hubs);
  if (!hub) return str;

  var at = str.indexOf(MARKER);
  if (at === -1) return str;

  var siteUrl = (hexo.config.url || '').replace(/[/]$/, '');
  var chinese = String(page.lang || 'zh-tw').toLowerCase() !== 'en';
  var label = chinese ? '主題專區' : 'Topic hub';
  var title = chinese && hub.title_zh ? hub.title_zh : hub.title;

  var aside = '<aside class="topic-hub-link"><p>' + label + ': <a href="' +
    esc(siteUrl + '/topics/' + hub.slug + '/') + '">' + esc(title) + '</a></p></aside>\n';

  return str.slice(0, at) + aside + str.slice(at);
});
