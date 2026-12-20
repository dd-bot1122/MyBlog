'use strict';

/**
 * Per-post attribution footer (author / permalink / license), in the post's language.
 *
 * Replaces hexo-addlink, whose single site-wide before_text/after_text put the
 * Chinese footer on the 14 English posts too — the landing pages Planet
 * PostgreSQL and Postgres Weekly readers arrive on. The Chinese footer below is
 * byte-identical to the old addlink config; English posts get the same footer
 * in English. Removing the `addlink:` block from _config.yml disables the
 * plugin (verified against hexo-addlink@1.0.4 source: no config, early return),
 * so there is no double footer. The dependency can be dropped in a later chore.
 *
 * Same hook the plugin used (before_post_render, layout post, Markdown), so
 * excerpt and feed behaviour are unchanged. scripts/planet-pg-feed.js strips
 * both language versions from the syndicated feed; scripts/lint-seo.js fails
 * the build if an English post renders the Chinese footer again.
 */

var LICENSE_URL = 'https://creativecommons.org/licenses/by-nc-sa/3.0/tw/';

hexo.extend.filter.register('before_post_render', function (data) {
  if (!data || data.layout !== 'post' || typeof data.content !== 'string') {
    return data;
  }
  // Guard against the filter running twice on the same post.
  if (data.content.indexOf('__此文作者__：Daniel Shih') !== -1 ||
      data.content.indexOf('__Author__: Daniel Shih') !== -1) {
    return data;
  }

  var permalink = data.permalink ||
    String(hexo.config.url || '').replace(/\/?$/, '/') +
      String(data.path || '').replace(/^\//, '');
  var link = '[' + permalink + '](' + permalink + ')';
  var isEnglish = String(data.lang || '').toLowerCase() === 'en';

  var footer = isEnglish
    ? '__Author__: Daniel Shih<br />__Permalink__: ' + link +
      '<br />__License__: Unless otherwise stated, all articles on this blog are licensed under ' +
      '<a href="' + LICENSE_URL + '">CC BY-NC-SA 3.0 TW</a>. Please credit the source when reposting!'
    : '__此文作者__：Daniel Shih(石頭)<br />__此文地址__：' + link +
      '<br />__版權聲明__：本博客所有文章除特別聲明外，均採用 ' +
      '<a href="' + LICENSE_URL + '">CC BY-NC-SA 3.0 TW</a> 許可協議。轉載請註明出處！';

  data.content += '\n\n' + footer + '\n';
  return data;
});
