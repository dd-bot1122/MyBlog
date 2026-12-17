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

/** True when the post carries every tag of at least one of the hub's rules. Ignores `exclude`. */
function matchesRules(post, hub) {
  var tags = tagSet(post);
  return (hub.rules || []).some(function (rule) {
    return rule.length > 0 && rule.every(function (tag) { return tags[norm(tag)]; });
  });
}

function matches(post, hub) {
  if ((hub.exclude || []).indexOf(post.slug) !== -1) return false;
  return matchesRules(post, hub);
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

var SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
var MAX_DESCRIPTION = 160;

/**
 * Checks the shape of `topic_hubs` so a typo in _config.yml produces one readable message instead of
 * a TypeError deep inside Hexo (a flat `rules` list, `exclude` written as a string, a missing slug...).
 * title, title_zh, summary, summary_zh, keywords and description may not contain < > or &: NexT prints
 * page.title and page.description unescaped in <title>, <h1> and the description block (but escapes them
 * in <meta>), so escaping in the generator would double-escape the meta tags.
 * `topic_hubs` absent or empty means the feature is off, which is valid.
 * @returns {string[]} one message per problem, empty when the config is fine.
 */
function validateHubs(hubs) {
  var problems = [];
  if (hubs == null) return problems;
  if (!Array.isArray(hubs)) return ['topic_hubs must be a list of hubs'];

  var seen = Object.create(null);
  hubs.forEach(function (hub, i) {
    var where = 'topic_hubs[' + i + ']' + (hub && typeof hub.slug === 'string' ? ' ("' + hub.slug + '")' : '');
    if (!hub || typeof hub !== 'object' || Array.isArray(hub)) {
      problems.push(where + ': must be a mapping');
      return;
    }

    if (typeof hub.slug !== 'string' || !SLUG.test(hub.slug)) {
      problems.push(where + ': slug must be lowercase letters, digits and hyphens');
    } else if (seen[hub.slug]) {
      problems.push(where + ': duplicate slug');
    } else {
      seen[hub.slug] = true;
    }

    ['title', 'summary', 'description'].forEach(function (field) {
      if (typeof hub[field] !== 'string' || !hub[field].trim()) {
        problems.push(where + ': ' + field + ' is required (non-empty text)');
      }
    });
    ['title_zh', 'summary_zh', 'keywords'].forEach(function (field) {
      if (hub[field] != null && typeof hub[field] !== 'string') problems.push(where + ': ' + field + ' must be text');
    });

    ['title', 'title_zh', 'summary', 'summary_zh', 'keywords', 'description'].forEach(function (field) {
      if (typeof hub[field] === 'string' && /[<>&]/.test(hub[field])) {
        problems.push(where + ': ' + field + ' must not contain < > or & (NexT prints title and description unescaped)');
      }
    });

    if (typeof hub.description === 'string' && hub.description.length > MAX_DESCRIPTION) {
      problems.push(where + ': description is ' + hub.description.length + ' characters; keep it at ' +
        MAX_DESCRIPTION + ' or fewer so search results do not cut it off');
    }

    var rulesOk = Array.isArray(hub.rules) && hub.rules.length > 0 && hub.rules.every(function (rule) {
      return Array.isArray(rule) && rule.length > 0 && rule.every(function (tag) {
        return typeof tag === 'string' && tag.trim();
      });
    });
    if (!rulesOk) {
      problems.push(where + ': rules must be a non-empty list of non-empty tag lists, e.g. [[WAL], [Rust, PostgreSQL]]');
    }

    ['exclude', 'start_here'].forEach(function (field) {
      if (hub[field] != null && !(Array.isArray(hub[field]) && hub[field].every(function (s) { return typeof s === 'string'; }))) {
        problems.push(where + ': ' + field + ' must be a list of post slugs');
      }
    });
  });

  return problems;
}

/** Throws one error listing every problem; used by the generator and the filter before they touch the config. */
function assertValidHubs(hubs) {
  var problems = validateHubs(hubs);
  if (problems.length) {
    throw new Error('topic_hubs in _config.yml is invalid:\n  ' + problems.join('\n  '));
  }
}

module.exports = {
  assignHubs: assignHubs,
  hubFor: hubFor,
  isIndexable: isIndexable,
  matchesRules: matchesRules,
  validateHubs: validateHubs,
  assertValidHubs: assertValidHubs
};
