'use strict';

/**
 * Appends a "topic hub" backlink to every post that belongs to a hub (see lib/hubs.js).
 *
 * The link goes at the END of the content rather than the top: the atom feeds and Planet
 * PostgreSQL build their excerpt from the first characters of a post, and a leading banner
 * would replace the first sentence of every excerpt.
 */

var hubsLib = require('../lib/hubs');
var esc = require('../lib/html').esc;

// A post's hub depends only on the post itself (its tags) and the config. Do NOT look it up in
// `hexo.locals.get('posts')`: during the render phase that list is still incomplete (a dry run
// saw 2 posts), so a cached site-wide map silently assigns nobody.
hexo.extend.filter.register('after_post_render', function (data) {
  if (data.layout !== 'post') return data;

  var hub = hubsLib.hubFor(data, hexo.config.topic_hubs || []);
  if (!hub) return data;

  var siteUrl = (hexo.config.url || '').replace(/[/]$/, '');
  var chinese = String(data.lang || 'zh-tw').toLowerCase() !== 'en';
  var label = chinese ? '主題專區' : 'Topic hub';
  var title = chinese && hub.title_zh ? hub.title_zh : hub.title;

  data.content += '\n<aside class="topic-hub-link"><p>' + label + ': <a href="' +
    esc(siteUrl + '/topics/' + hub.slug + '/') + '">' + esc(title) + '</a></p></aside>\n';
  return data;
});
