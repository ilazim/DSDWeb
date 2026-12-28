// SPDX-License-Identifier: GPL-3.0-or-later
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked, Renderer } from 'marked';
import { appDescription, appTitle, pages, production, repository, sections } from './pages.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const docs = '/docs/';
const media = '/docs/media/';
const defaultImage = `${media}gallery/web-monitor-graphite.png`;
const bySource = new Map([['docs/guide/README.md', docs], ...pages.map((page) => [page.source, page.url])]);

function escape(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function metadata(title, description, url, image = defaultImage) {
  const absolute = `${production}${url}`;
  return `<title>${escape(title)}</title>
    <meta name="description" content="${escape(description)}">
    <link rel="canonical" href="${absolute}">
    <meta property="og:site_name" content="DSDWeb">
    <meta property="og:type" content="website">
    <meta property="og:title" content="${escape(title)}">
    <meta property="og:description" content="${escape(description)}">
    <meta property="og:url" content="${absolute}">
    <meta property="og:image" content="${production}${image}">
    <meta property="og:image:alt" content="DSDWeb application screenshot">
    <meta name="twitter:card" content="summary_large_image">`;
}

function shell({ title, description, url, image, body, schema, notFound = false }) {
  return `<!doctype html>
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${notFound ? '<title>Page not found | DSDWeb</title>' : metadata(title, description, url, image)}
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="stylesheet" href="/docs/docs.css">
  ${schema ? `<script type="application/ld+json">${JSON.stringify(schema).replaceAll('<', '\\u003c')}</script>` : ''}
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header class="top"><div class="frame top-inner">
    <a class="brand" href="/docs/"><img width="24" height="24" src="/favicon.svg" alt=""><span>DSDWEB</span><span class="brand-section">DOCS</span></a>
    <nav aria-label="Site"><a href="${repository}/wiki">Wiki</a><a href="${repository}">GitHub</a><a class="button primary" href="/">Open DSDWeb</a></nav>
  </div></header>
  ${body}
  <footer class="foot"><div class="frame foot-inner"><span>DSDWeb · Open-source digital voice decoder</span>
    <nav aria-label="Project links"><a href="/docs/readme/">README</a><a href="${repository}/wiki">Wiki</a><a href="${repository}/issues">Report an issue</a></nav>
  </div></footer>
</body>
</html>\n`;
}

function resolveLink(href, source, page) {
  href = href.replaceAll('&#39;', "'").replaceAll('&amp;', '&');
  if (href.startsWith(`${production}/docs/`)) return href.slice(production.length);
  if (/^(https?:|mailto:|\/|#)/i.test(href)) {
    if (href.startsWith('//')) return `https:${href}`;
    return href;
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(href)) return '#main';
  const [, file, tail] = /^([^?#]*)(.*)$/.exec(href);
  const local = path.posix.normalize(path.posix.join(path.posix.dirname(source), file));
  if (bySource.get(local) === page.url && tail.startsWith('#')) return tail;
  if (bySource.has(local)) return `${bySource.get(local)}${tail}`;
  if (local.startsWith('docs/screenshots/') || local.startsWith('docs/images/')) return `${media}${local.split('/').slice(2).join('/')}${tail}`;
  return `${repository}/blob/main/${local.split('/').map(encodeURIComponent).join('/')}${tail}`;
}

function renderArticle(page) {
  const headings = [];
  const ids = new Set();
  const renderer = new Renderer();
  renderer.heading = function ({ tokens, depth, text }) {
    const base = text.toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-') || 'section';
    let id = base;
    for (let suffix = 2; ids.has(id); suffix++) id = `${base}-${suffix}`;
    ids.add(id);
    const heading = this.parser.parseInline(tokens);
    if (depth === 2) headings.push({ id, text: heading.replace(/<[^>]+>/g, '') });
    return `<h${depth} id="${escape(id)}">${heading}</h${depth}>\n`;
  };
  renderer.link = function ({ href, title, tokens }) {
    return `<a href="${escape(resolveLink(href, page.source, page))}"${title ? ` title="${escape(title)}"` : ''}>${this.parser.parseInline(tokens)}</a>`;
  };
  renderer.image = ({ href, text, title }) => `<img src="${escape(resolveLink(href, page.source, page))}" alt="${escape(text)}"${title ? ` title="${escape(title)}"` : ''} loading="lazy" decoding="async">`;
  const renderTable = renderer.table;
  renderer.table = function (token) { return `<div class="table-scroll" tabindex="0" role="region" aria-label="Table">${renderTable.call(this, token)}</div>`; };
  renderer.html = ({ text }) => {
    // Keep only the README's native galleries and stable legacy anchors from raw Markdown HTML.
    if (/^<\/?(?:details|summary)>[\s\S]*$/i.test(text) && !/<(?!\/?(?:details|summary)>)/i.test(text)) return text;
    const anchor = /^<a id="([a-z0-9-]+)"><\/a>\s*$/i.exec(text);
    return anchor ? `<span id="${anchor[1]}"></span>` : '';
  };
  let markdown = readFileSync(path.join(root, page.source), 'utf8');
  // Normalize the README's one raw screenshot link before Markdown rendering.
  markdown = markdown.replace(/^<a href="(docs\/screenshots\/[^"]+)"><img src="\1" width="\d+" alt="([^"]+)"><\/a>\s*$/m, '[![$2]($1)]($1)\n');
  const content = new Marked({ renderer }).parse(markdown);
  if (Array.from(content.matchAll(/<h1\b/g)).length !== 1) throw new Error(`Expected a single guide title in ${page.source}`);
  return { content, headings };
}

function navigation(active) {
  return `<nav class="guide-nav" aria-label="Guides"><a href="/docs/">Documentation home</a>${sections.map((section) =>
    `<p>${escape(section.title)}</p><ul>${pages.filter((page) => page.section === section.title).map((page) =>
      `<li><a href="${page.url}"${active === page ? ' aria-current="page"' : ''}>${escape(page.title)}</a></li>`).join('')}</ul>`).join('')}</nav>`;
}

function breadcrumbs(page) {
  const items = [
    { name: 'DSDWeb', item: `${production}/` },
    { name: 'Documentation', item: `${production}${docs}` },
    { name: page.title, item: `${production}${page.url}` },
  ];
  return { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: items.map((item, index) =>
    ({ '@type': 'ListItem', position: index + 1, ...item })) };
}

function guide(page) {
  const { content, headings } = renderArticle(page);
  const toc = headings.length > 1 ? `<nav class="on-page" aria-label="On this page"><p>On this page</p><ul>${headings.map(({ id, text }) =>
    `<li><a href="#${escape(id)}">${text}</a></li>`).join('')}</ul></nav>` : '';
  const related = pages.filter((other) => other !== page && other.section === page.section);
  return shell({ title: `${page.title} | DSDWeb docs`, description: page.description, url: page.url,
    image: page.image ? `${media}gallery/${page.image}` : defaultImage, schema: breadcrumbs(page), body: `
    <div class="frame article-layout">
      <main id="main" class="article" tabindex="-1">
        <nav class="crumbs" aria-label="Breadcrumb"><a href="/">DSDWeb</a><span><a href="/docs/">Documentation</a></span><span>${escape(page.title)}</span></nav>
        <article>${content}</article>
        ${related.length ? `<nav class="related" aria-label="Related guides"><h2>Related guides</h2>${related.map((other) => `<a href="${other.url}">${escape(other.title)}</a>`).join('')}</nav>` : ''}
        <a class="source" href="${repository}/blob/${page.sourceRef}/${page.source}">View source on GitHub</a>
      </main>
      <aside>${navigation(page)}</aside>
      ${toc}
    </div>` });
}

function home() {
  return shell({ title: 'DSDWeb Documentation — P25, DMR, RTL-SDR & Remote',
    description: 'Official DSDWeb guides for browser-based digital voice decoding, P25 and DMR trunking, RTL-SDR, receiver sharing, Android Remote and private headless receiver setup.',
    url: docs, body: `
    <main id="main" class="frame" tabindex="-1">
      <section class="hero">
        <div><p class="kicker">DSDWEB / USER GUIDES</p><h1>DSDWeb documentation</h1>
        <p class="lede">Decode P25, DMR and other digital radio signals in your browser. Learn how to connect an RTL-SDR, follow compatible trunked systems, or listen from a phone.</p>
        <div class="actions"><a class="button primary" href="/docs/quick-start/">Try a P25 replay</a><a class="button" href="/docs/rtl-sdr/">Set up an RTL-SDR</a></div></div>
        <figure><img width="1440" height="900" src="${defaultImage}" alt="DSDWeb Graphite monitor showing a P25 Phase 1 replay, spectrum, waterfall and call activity"><figcaption>P25 Phase 1 · Public I/Q replay · Graphite</figcaption></figure>
      </section>
      <div class="sections">${sections.map((section, index) => `<section aria-labelledby="group-${index}"><h2 id="group-${index}">${escape(section.title)}</h2><div class="cards">${pages.filter((page) => page.section === section.title).map((page) =>
        `<a class="card" href="${page.url}"><h3>${escape(page.title)}<span aria-hidden="true">↗</span></h3><p>${escape(page.description)}</p></a>`).join('')}${index === sections.length - 1 ? `<a class="card" href="${repository}/wiki"><h3>Project Wiki<span aria-hidden="true">↗</span></h3><p>More walkthroughs, release status and technical links on GitHub.</p></a>` : ''}</div></section>`).join('')}</div>
    </main>` });
}

export function buildDocs(destination, indexable) {
  const write = (file, contents) => {
    const output = path.join(destination, file);
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, contents);
  };
  write('docs/index.html', home());
  for (const page of pages) write(`docs/${page.slug}/index.html`, guide(page));
  write('404.html', shell({ notFound: true, body: '<main class="frame article missing" id="main" tabindex="-1"><p class="kicker">404 / NOT FOUND</p><h1>Page not found</h1><p>Look for another guide or open the receiver app.</p><p class="actions"><a class="button primary" href="/docs/">Find a guide</a><a class="button" href="/">Open DSDWeb</a></p></main>' }));
  write('robots.txt', `User-agent: *\nAllow: /\n${indexable ? `\nSitemap: ${production}/sitemap.xml\n` : ''}`);
  if (indexable) write('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${['/', docs, ...pages.map((page) => page.url)].map((url) => `  <url><loc>${production}${url}</loc></url>`).join('\n')}\n</urlset>\n`);
  cpSync(new URL('./docs.css', import.meta.url), path.join(destination, 'docs/docs.css'));
  cpSync(path.join(root, 'docs/screenshots'), path.join(destination, 'docs/media'), { recursive: true });
  cpSync(path.join(root, 'docs/images'), path.join(destination, 'docs/media'), { recursive: true });
  const baseHeaders = readFileSync(path.join(root, 'apps/web/public/_headers'), 'utf8');
  if (!indexable) rmSync(path.join(destination, 'sitemap.xml'), { force: true });
  write('_headers', indexable ? baseHeaders : `${baseHeaders.trimEnd()}\n  X-Robots-Tag: noindex\n`);
}

/** @param {boolean} indexable @returns {import('vite').Plugin} */
export function docsSite(indexable) {
  let output;
  return {
    name: 'dsdweb-docs',
    apply: 'build',
    configResolved(config) { output = path.resolve(config.root, config.build.outDir); },
    transformIndexHtml(html) {
      const site = { '@context': 'https://schema.org', '@type': 'WebSite', name: 'DSDWeb', url: `${production}/` };
      return html.replace('<title>DSDWeb</title>', `${metadata(appTitle, appDescription, '/')}
        <script type="application/ld+json">${JSON.stringify(site)}</script>`);
    },
    closeBundle() { buildDocs(output, indexable); },
  };
}
