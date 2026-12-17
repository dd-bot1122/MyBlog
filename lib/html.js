'use strict';

/** Escapes text for HTML element content and double-quoted attribute values. */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Strips tags repeatedly so that removing one tag cannot reveal another. */
function stripTags(s) {
  var previous;
  var output = String(s == null ? '' : s);
  do {
    previous = output;
    output = output.replace(/<[^<>]*>/g, '');
  } while (output !== previous);
  return output;
}

// JSON lets any character be written as a unicode escape (backslash, "u", four hex digits).
// That escape is built from char code 92 (backslash) on purpose: written literally, an editor,
// shell heredoc or template layer can decode it into a bare angle bracket, which silently
// turns the replacement below into a no-op that still looks correct in review.
var JSON_LT = String.fromCharCode(92) + 'u003c';

/** JSON for an inline <script type="application/ld+json">: a "<" must not be able to end the script. */
function jsonForScript(value) {
  return JSON.stringify(value).split('<').join(JSON_LT);
}

module.exports = { esc: esc, stripTags: stripTags, jsonForScript: jsonForScript };
