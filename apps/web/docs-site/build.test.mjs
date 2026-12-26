// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { expect, test } from 'vitest';
import { buildDocs } from './build.mjs';
import { pages, production } from './pages.mjs';

function withSite(indexable, check) {
  const output = mkdtempSync(path.join(tmpdir(), 'dsdweb-docs-'));
  try {
    buildDocs(output, indexable);
    check((file) => readFileSync(path.join(output, file), 'utf8'));
  } finally { rmSync(output, { recursive: true, force: true }); }
}

test('public guides ship readable HTML, canonical links, local assets and a complete sitemap', () => {
  withSite(true, (read) => {
    const routes = ['/docs/', ...pages.map((page) => page.url)];
    const titles = new Set();
    const descriptions = new Set();
    const documents = new Map();
    for (const url of routes) {
      const document = new JSDOM(read(`${url.slice(1)}index.html`), { url: `${production}${url}` }).window.document;
      documents.set(url, document);
      expect(document.querySelectorAll('h1')).toHaveLength(1);
      expect(document.querySelectorAll('link[rel=canonical]')).toHaveLength(1);
      expect(document.querySelector('link[rel=canonical]').href).toBe(`${production}${url}`);
      expect(document.querySelector('meta[property="og:url"]').content).toBe(`${production}${url}`);
      expect(document.querySelector('main').textContent.trim().length).toBeGreaterThan(150);
      titles.add(document.title);
      descriptions.add(document.querySelector('meta[name=description]').content);
    }
    expect(titles.size).toBe(routes.length);
    expect(descriptions.size).toBe(routes.length);
    for (const [url, document] of documents) {
      for (const link of document.querySelectorAll('a[href]')) {
        const target = new URL(link.href, `${production}${url}`);
        if (target.origin === production && target.pathname.startsWith('/docs/') && !target.pathname.startsWith('/docs/media/')) {
          expect(documents.has(target.pathname), `${url} → ${target.pathname}`).toBe(true);
          if (target.hash) expect(documents.get(target.pathname).getElementById(decodeURIComponent(target.hash.slice(1))), `${url} → ${target.pathname}${target.hash}`).not.toBeNull();
        }
      }
      for (const image of document.querySelectorAll('img[src^="/docs/media/"]')) expect(() => read(image.getAttribute('src').slice(1))).not.toThrow();
    }
    expect(read('robots.txt')).toContain(`Sitemap: ${production}/sitemap.xml`);
    expect([...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1])).toEqual(['/', ...routes].map((url) => production + url));
    expect(read('_headers')).not.toContain('noindex');
  });
});

test('preview remains crawlable for noindex and preserves isolation headers', () => {
  withSite(false, (read) => {
    expect(read('robots.txt')).not.toContain('Sitemap:');
    expect(() => read('sitemap.xml')).toThrow();
    expect(read('_headers')).toContain('Cross-Origin-Embedder-Policy: credentialless');
    expect(read('_headers')).toContain('X-Robots-Tag: noindex');
    expect(read('404.html')).toContain('<h1>Page not found</h1>');
  });
});
