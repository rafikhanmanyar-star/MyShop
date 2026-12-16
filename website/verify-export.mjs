import { readFileSync, statSync } from 'node:fs';
import assert from 'node:assert/strict';

const read = path => readFileSync('out/' + path, 'utf8');
const paths = ['/', '/contact', '/about', '/features', '/utilities', '/privacy-policy',
  '/return-policy', '/terms-and-conditions', '/delete-account'];
const root = 'https://obostores.com';
const sitemap = read('sitemap.xml');
assert(read('robots.txt').includes(root + '/sitemap.xml'));
for (const path of paths) {
  const html = read(path === '/' ? 'index.html' : path.slice(1) + '.html');
  assert(html.includes('href="tel:+923419493062"'), path);
  assert(html.includes('rel="canonical" href="' + root + (path === '/' ? '' : path) + '"'), path);
  assert(sitemap.includes('<loc>' + root + (path === '/' ? '' : path) + '</loc>'), path);
  assert.doesNotMatch(html, /mailto:|obostore\.com|\.pages\.dev|\.onrender\.com|shop\.obostores\.com|REPLACE_WITH_|\/scan-to-order-qr/);
  for (const [, url] of html.matchAll(/(?:src|href)="(\/[^"]*)"/g)) {
    const target = url.split(/[?#]/)[0];
    if (!paths.includes(target)) assert(statSync('out' + target).isFile(), target);
  }
}
assert(read('404.html').includes('Page not found'));
console.log('Verified all nine pages, phone links, metadata, assets and 404.');
