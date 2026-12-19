'use strict';

/**
 * Injects keywords, JSON-LD (@graph), and repairs the social/meta tags NexT emits.
 *
 * Repairs applied here rather than in the theme template so they are version-independent:
 *   - og:image      NexT falls back to one generic image for every post. 119 of 135 posts
 *                   shared it, so every share of an architecture-diagram post rendered the
 *                   same placeholder card. Now falls back to the post's first inline image.
 *   - twitter:card  was `summary` (small square) against a 1200x630 image. Now
 *                   `summary_large_image`.
 *   - og:url        was the `/index.html` variant while rel=canonical was the clean URL,
 *                   so Facebook/LINE/Slack accrued shares to a different URL than Google
 *                   indexed. Now matches canonical exactly.
 *   - og:locale /   were hardcoded to the site language even on the 13 fully-English
 *     <html lang>   posts. Now follow the post's own `lang` frontmatter.
 */

var LOCALE_MAP = {
  'en': 'en_US',
  'zh-tw': 'zh_TW',
  'zh-hant-tw': 'zh_TW'
};

var HTML_LANG_MAP = {
  'en': 'en',
  'zh-tw': 'zh-Hant-TW',
  'zh-hant-tw': 'zh-Hant-TW'
};

hexo.extend.filter.register('after_render:html', function (str, data) {
  var page = data.page || data;
  var config = hexo.config;
  var siteUrl = (config.url || '').replace(/\/$/, '');

  var isPost = page.layout === 'post' || page.type === 'post';
  var pageLang = String(page.lang || config.language || 'zh-tw');
  var langKey = pageLang.toLowerCase();

  // ------------------------------------------------------------- resolve image
  var image = resolveImage(page, siteUrl);
  var isDefaultImage = image === defaultImage(siteUrl);
  var person = buildPerson(config, siteUrl);
  var isAbout = page.path === 'about/index.html';

  // ------------------------------------------------- repair NexT's social tags
  str = setMetaProperty(str, 'og:image', image);
  str = setMetaProperty(str, 'og:image:url', image);
  str = setMetaName(str, 'twitter:image', image);
  str = setMetaName(str, 'twitter:card', 'summary_large_image');

  // og:url must equal rel=canonical. NexT emits the /index.html variant.
  str = str.replace(
    /(<meta\s+property="og:url"\s+content=")([^"]*)(")/i,
    function (m, pre, url, post) {
      return pre + url.replace(/index\.html$/, '') + post;
    }
  );

  if (LOCALE_MAP[langKey]) {
    str = setMetaProperty(str, 'og:locale', LOCALE_MAP[langKey]);
  }
  if (HTML_LANG_MAP[langKey]) {
    str = str.replace(/(<html[^>]*\slang=")([^"]*)(")/i, function (m, pre, old, post) { return pre + HTML_LANG_MAP[langKey] + post; });
  }

  // --------------------------------------------------------------- injections
  var injection = '';

  if (page.keywords) {
    injection += '<meta name="keywords" content="' + escapeHtml(page.keywords) + '">\n';
  } else if (page.tags && page.tags.length) {
    var tagNames = [];
    page.tags.forEach(function (tag) { tagNames.push(tag.name); });
    if (tagNames.length) {
      injection += '<meta name="keywords" content="' + escapeHtml(tagNames.join(',')) + '">\n';
    }
  } else if (config.keywords) {
    injection += '<meta name="keywords" content="' + escapeHtml(config.keywords) + '">\n';
  }

  var graphItems = [{
    '@type': 'WebSite',
    'name': config.title,
    'url': siteUrl,
    'description': config.description,
    'inLanguage': htmlLang(config.language)
  }];

  if (isPost) {
    var postUrl = siteUrl + '/' + (page.path || '').replace(/index\.html$/, '');

    var description = page.description || '';
    if (typeof description === 'object' && description.toString) {
      description = description.toString();
    }
    description = description.replace(/<[^>]*>/g, '').substring(0, 200).trim();

    var keywords = [];
    if (page.keywords) {
      keywords = typeof page.keywords === 'string'
        ? page.keywords.split(',').map(function (k) { return k.trim(); })
        : [];
    } else if (page.tags && page.tags.length) {
      page.tags.forEach(function (tag) { keywords.push(tag.name); });
    }

    var contentText = (page.content || '').replace(/<[^>]*>/g, '');
    var wordCount = contentText.replace(/\s+/g, ' ').trim().split(/\s+/).length;
    var cjkChars = contentText.match(/[一-鿿㐀-䶿]/g);
    if (cjkChars) wordCount += cjkChars.length;

    var articleSection = '';
    if (page.categories && page.categories.length) {
      page.categories.forEach(function (cat) {
        if (!articleSection) articleSection = cat.name;
      });
    }

    var authorId = person['@id'];

    var blogPostingSchema = {
      '@type': 'BlogPosting',
      '@id': postUrl + '#article',
      'mainEntityOfPage': { '@type': 'WebPage', '@id': postUrl },
      'headline': page.title,
      'description': description,
      'datePublished': page.date ? page.date.toISOString() : '',
      'dateModified': page.updated ? page.updated.toISOString() : (page.date ? page.date.toISOString() : ''),
      'wordCount': wordCount,
      'author': { '@id': authorId },
      'publisher': { '@id': authorId },
      'url': postUrl,
      'inLanguage': htmlLang(pageLang)
    };

    if (articleSection) blogPostingSchema.articleSection = articleSection;
    if (keywords.length) blogPostingSchema.keywords = keywords.join(',');
    if (!isDefaultImage) blogPostingSchema.image = { '@type': 'ImageObject', 'url': image };

    graphItems.push(blogPostingSchema);

    // A single Person node, referenced by @id from every article, instead of 135
    // disconnected author blobs. Gives AI/search a resolvable entity for "Daniel Shih".
    graphItems.push(person);

    var breadcrumbItems = [
      { '@type': 'ListItem', 'position': 1, 'name': 'Home', 'item': siteUrl }
    ];

    if (page.categories && page.categories.length) {
      var pos = 2;
      page.categories.forEach(function (cat) {
        breadcrumbItems.push({
          '@type': 'ListItem', 'position': pos, 'name': cat.name, 'item': siteUrl + '/' + cat.path
        });
        pos++;
      });
      breadcrumbItems.push({ '@type': 'ListItem', 'position': pos, 'name': page.title, 'item': postUrl });
    } else {
      breadcrumbItems.push({ '@type': 'ListItem', 'position': 2, 'name': page.title, 'item': postUrl });
    }

    graphItems.push({ '@type': 'BreadcrumbList', 'itemListElement': breadcrumbItems });
  }

  if (isAbout) {
    graphItems.push({
      '@type': 'ProfilePage',
      '@id': siteUrl + '/about/#profilepage',
      'url': siteUrl + '/about/',
      'name': page.title,
      'mainEntity': { '@id': person['@id'] }
    });
    graphItems.push(person);
  }

  // Paired translations declare the same `hreflang:` map in frontmatter; emit the
  // full alternate set (self included) on every version, as search engines ignore
  // one-way annotations. x-default points at the English version when present.
  if (isPost && page.hreflang && typeof page.hreflang === 'object') {
    var alternates = [];
    Object.keys(page.hreflang).forEach(function (code) {
      var target = String(page.hreflang[code] || '');
      if (/^[a-zA-Z-]+$/.test(code) && /^\/[a-z0-9\-\/]*$/i.test(target)) {
        alternates.push({ code: code, url: siteUrl + target });
      }
    });
    if (alternates.length > 1) {
      alternates.forEach(function (alt) {
        injection += '<link rel="alternate" hreflang="' + alt.code + '" href="' + alt.url + '">\n';
      });
      var xDefault = alternates.filter(function (alt) { return alt.code === 'en'; })[0] || alternates[0];
      injection += '<link rel="alternate" hreflang="x-default" href="' + xDefault.url + '">\n';
    }
  }

  injection += jsonLd({ '@context': 'https://schema.org', '@graph': graphItems });

  return insertBeforeHeadEnd(str, injection);
});

// ------------------------------------------------------------------- helpers

// Images that are page furniture, not article content — never use them as the share card.
var NON_CONTENT_IMAGE = /default-og-image|donation-qr|stackoverflow\.com\/users\/flair|credly|flagcounter|badge|shields\.io/i;

// Poor share cards: plain http (mixed content), data URIs, animated GIFs, and hosts that answer
// 403 to scrapers (iThome re-prints, the GitBook blob CDN, GitHub's camo image proxy).
var UNUSABLE_IMAGE = /^(?:http:\/\/|data:)|\.gif(?:[?#].*)?$|ithelp\.ithome\.com\.tw|gblobscdn\.gitbook\.com|camo\.githubusercontent\.com/i;

// BCP-47 tag matching what <html lang> uses, so every inLanguage in the graph agrees.
function htmlLang(value) {
  var v = String(value || 'zh-tw');
  return HTML_LANG_MAP[v.toLowerCase()] || v;
}

function resolveImage(page, siteUrl) {
  if (page.photos && page.photos.length && typeof page.photos[0] === 'string' && page.photos[0] && !UNUSABLE_IMAGE.test(page.photos[0])) {
    return absolutise(page.photos[0], siteUrl);
  }

  // Fall back to the post's own first inline image before the site-wide default,
  // so each post gets a distinct share card instead of 119 identical ones.
  var re = /<img[^>]+src=["']([^"']+)["']/gi;
  var m;
  while ((m = re.exec(String(page.content || ''))) !== null) {
    if (m[1] && !NON_CONTENT_IMAGE.test(m[1]) && !UNUSABLE_IMAGE.test(m[1])) {
      return absolutise(m[1], siteUrl);
    }
  }

  return defaultImage(siteUrl);
}

function absolutise(url, siteUrl) {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.indexOf('//') === 0) return 'https:' + url;
  // The markdown renderer prefixes the site root, so relative sources arrive as "/../images/x.png" or "/./x.png"; strip the dot-segments and leading slashes and root the path at the site.
  return siteUrl + '/' + url.replace(/^(?:\/|\.{1,2}\/)+/, '');
}

// Function replacers: a string replacement would interpret "$&", "$'" and "$`" found in
// titles, descriptions or URLs and corrupt the page.
function insertBeforeHeadEnd(str, html) {
  return str.replace('</head>', function () { return html + '</head>'; });
}

function setMetaProperty(str, prop, value) {
  var re = new RegExp('(<meta\\s+property="' + prop + '"\\s+content=")([^"]*)(")', 'i');
  return str.replace(re, function (m, pre, old, post) { return pre + escapeHtml(value) + post; });
}

function setMetaName(str, name, value) {
  var re = new RegExp('(<meta\\s+name="' + name + '"\\s+content=")([^"]*)(")', 'i');
  if (re.test(str)) {
    return str.replace(re, function (m, pre, old, post) { return pre + escapeHtml(value) + post; });
  }
  return insertBeforeHeadEnd(str, '<meta name="' + name + '" content="' + escapeHtml(value) + '">\n');
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// "<" is escaped so a title containing "</script>" cannot terminate the JSON-LD block.
function jsonLd(data) {
  return '<script type="application/ld+json">' +
    JSON.stringify(data).replace(/</g, '\\u003c') +
    '</script>\n';
}

// One Person node, referenced by @id from every article and from /about/.
function buildPerson(config, siteUrl) {
  return {
    '@type': 'Person',
    '@id': siteUrl + '/about/#person',
    'name': config.author,
    'url': siteUrl + '/about/',
    'jobTitle': 'Software Engineer',
    'knowsAbout': ['PostgreSQL', 'Rust', 'C#', 'Database Internals', 'pgrx'],
    'sameAs': [
      'https://github.com/isdaniel',
      'https://stackoverflow.com/users/5176071/d-shih',
      'https://www.linkedin.com/in/bing-shiu-shih-a63151b5/',
      'https://crates.io/users/isdaniel'
    ]
  };
}

function defaultImage(siteUrl) {
  return siteUrl + '/images/default-og-image.png';
}
