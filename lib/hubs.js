'use strict';

/**
 * Topic-hub assignment, free of any Hexo dependency so `node --test` can exercise it.
 *
 * A post joins the FIRST hub (in config order) whose rules match it. Hubs are therefore
 * mutually exclusive: every member gets exactly one hub backlink, and two hub pages never
 * compete for the same article.
 *
 * Hub shape (from `topic_hubs` in _config.yml):
 *   { slug, title, title_zh, summary, summary_zh,
 *     rules: [[tag, ...], ...],   a post matches when it carries ALL tags of at least one rule
 *     exclude: [postSlug, ...],   always wins over rules
 *     start_here: [postSlug, ...] editorial "read these first" picks }
 * Tags compare case-insensitively. `posts` must be a plain array (use `.toArray()` on Hexo queries).
 */

function norm(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

/** Accepts plain strings (tests) and Hexo Warehouse documents ({ name }). */
function tagSet(post) {
  var set = Object.create(null);
  if (post.tags && typeof post.tags.forEach === 'function') {
    post.tags.forEach(function (tag) {
      set[norm(typeof tag === 'string' ? tag : tag && tag.name)] = true;
    });
  }
  return set;
}

function isIndexable(post) {
  return !(post.robots && /noindex/i.test(String(post.robots)));
}

function matches(post, hub) {
  if ((hub.exclude || []).indexOf(post.slug) !== -1) return false;
  var tags = tagSet(post);
  return (hub.rules || []).some(function (rule) {
    return rule.length > 0 && rule.every(function (tag) { return tags[norm(tag)]; });
  });
}

function newestFirst(a, b) {
  return (+b.date || 0) - (+a.date || 0);
}

/**
 * The hub a single post belongs to: the first hub whose rules match, or null (noindex posts,
 * excluded posts and posts matching no rule). Needs only the post itself, which matters:
 * during Hexo's render phase `hexo.locals.get('posts')` is still incomplete, so anything that
 * runs per post at render time must not depend on a site-wide post list.
 */
function hubFor(post, hubs) {
  if (!isIndexable(post)) return null;
  for (var i = 0; i < hubs.length; i++) {
    if (matches(post, hubs[i])) return hubs[i];
  }
  return null;
}

/** @returns {Array<{hub: object, posts: object[]}>} one entry per hub, in hub order, newest post first. */
function assignHubs(posts, hubs) {
  var result = hubs.map(function (hub) { return { hub: hub, posts: [] }; });

  posts.slice().sort(newestFirst).forEach(function (post) {
    var hub = hubFor(post, hubs);
    if (hub) result[hubs.indexOf(hub)].posts.push(post);
  });

  return result;
}

module.exports = { assignHubs: assignHubs, hubFor: hubFor, isIndexable: isIndexable };
