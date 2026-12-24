'use strict';
const Module = require('node:module');
const { pathToFileURL } = require('node:url');
const { escapeHtml } = require('./util');

let sanitize;
/**
 * Must finish before anything here is used. sanitize-html calls require() on htmlparser2, which is
 * an ES module; some serverless Node setups refuse that. import() always works, so the parser is
 * imported first and placed where that require() will find it. Do not solve this by forcing an
 * older htmlparser2: sanitize-html relies on how the current one reads broken HTML.
 */
async function loadSanitizer() {
  if (sanitize) return;
  const file = Module.createRequire(require.resolve('sanitize-html')).resolve('htmlparser2');
  if (!require.cache[file]) {
    const m = new Module(file);
    m.filename = file;
    m.exports = { ...await import(pathToFileURL(file).href) };
    m.loaded = true;
    require.cache[file] = m;
  }
  sanitize = require('sanitize-html');
}

function cleanBody(html) {
  return sanitize(String(html ?? ''), {
    allowedTags: ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'a', 'img', 'iframe'],
    allowedAttributes: {
      a: ['href', 'target', 'rel'],
      img: ['src', 'alt'],
      iframe: ['src', 'width', 'height', 'allowfullscreen'],
    },
    allowedSchemes: ['https', 'http', 'mailto', 'tel'],
    allowedSchemesByTag: { img: ['https', 'http'], iframe: ['https'] },
    allowProtocolRelative: false,
    allowedIframeHostnames: ['www.youtube.com', 'www.youtube-nocookie.com'],
    transformTags: {
      div: 'p', h1: 'h2',
      a: sanitize.simpleTransform('a', { target: '_blank', rel: 'noopener' }),
    },
    exclusiveFilter: (f) => (f.tag === 'iframe' || f.tag === 'img') && !f.attribs.src,
  }).trim();
}
const plainText = (html) => sanitize(String(html ?? ''), { allowedTags: [], allowedAttributes: {} }).replace(/&nbsp;|\u00a0/g, ' ').trim();

/** The HTML stored in the Blogger post. The theme lifts .pd-byline into the article header. */
function renderPost(article, author, cfg) {
  const e = escapeHtml;
  const parts = [];
  if (article.image) parts.push(`<div class="pd-lead-image separator"><img src="${e(article.image)}" alt="${e(article.title)}" /></div>`);
  if (article.summary) parts.push(`<p class="pd-summary"><strong>${e(article.summary)}</strong></p>`);
  parts.push(article.body);
  const name = author.show_public && author.status === 'active'
    ? `<a href="${cfg.publicUrl}/r/${author.id}">${e(author.name)}</a>` : e(author.name);
  const role = [author.designation, author.district].filter(Boolean).map(e).join(', ');
  parts.push(`<p class="pd-byline">रिपोर्ट: ${name}${role ? ` (${role})` : ''}</p>`);
  return parts.join('\n');
}
module.exports = { loadSanitizer, cleanBody, plainText, renderPost };
