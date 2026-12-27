#!/usr/bin/env node
/**
 * verify-views.js — post-change sanity check for the built site.
 *
 * Cross-checks the catalogue against the built Recently Added / Recently
 * Catalogued pages and validates cover files. Run after any change that
 * touches book data, templates, or filters:
 *
 *   npm run build && node scripts/verify-views.js
 *   node scripts/verify-views.js <dir>     a build written with --output=<dir>
 *
 * Matches books by page slug (not title) to survive duplicate titles,
 * and reads the built HTML (not the templates) so it checks what a
 * visitor actually gets.
 */

const fs = require('fs');
const path = require('path');
const { loadCatalogSync } = require('./utils/catalog');
const { parseAccessionDate } = require('../.eleventy.js');

// The build to check: an argument, SITE_DIR, or the repo's _site.
const SITE = path.resolve(process.argv[2] || process.env.SITE_DIR || path.join(__dirname, '..', '_site'));
const BACKFILL_DAYS = 7; // must match recentlyCatalogued filter in .eleventy.js
const VIEW_LIMIT = 120;  // must match recentlyAdded(120) / recentlyCatalogued(120) in templates
const RECENTLY_ADDED_WINGS = new Set(['art', 'ephemera']);
const RECENTLY_CATALOGUED_WING = 'art';

// Exclusions mirrored from src/collections/recently_added.html
function isExcludedFromRecentlyAdded(book) {
  return (
    book.publisher === 'BUTT Publications' ||
    book.author_last === 'Ethridge' ||
    String(book.id) === '1859'
  );
}

// Per-book markers in the built HTML. The card link slug is primary, but
// Eleventy's slugify handles accents/&/apostrophes differently than a
// reimplementation would, so also try the HTML-escaped title + id comment.
function markers(book) {
  const slugify = s => String(s).toLowerCase().normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const m = [`_${book.id}/`];
  if (book.custom_page_url) m.push(book.custom_page_url);
  m.push(`/books/${slugify(book.author_last || '')}_${slugify(book.title || '')}_${book.id}/`);
  return m;
}
const onPage = (html, book) => markers(book).some(m => html.includes(m));

(async () => {
  let errors = 0;
  const fail = msg => { console.log('  ✗', msg); errors++; };

  const catPath = path.join(SITE, 'collections', 'recently_catalogued.html');
  const addedPath = path.join(SITE, 'collections', 'recently_added.html');
  for (const p of [catPath, addedPath]) {
    if (!fs.existsSync(p)) {
      console.log('✗ missing built page:', p, '— run npm run build first');
      process.exit(1);
    }
  }
  const cat = fs.readFileSync(catPath, 'utf8');
  const added = fs.readFileSync(addedPath, 'utf8');

  const books = loadCatalogSync().data;

  // Expected top-120 sets matching recently_added.html (art + ephemera) and
  // recently_catalogued.html (art) after .eleventy.js filter logic.
  const expectedAdded = books
    .filter(b => RECENTLY_ADDED_WINGS.has(b.collection))
    .map(b => {
      const a = parseAccessionDate(b.accession_no);
      const c = parseAccessionDate(b.cataloged_date);
      let displayDate = a;
      if (a && c) {
        const days = Math.abs((c - a) / 86400000);
        displayDate = days < BACKFILL_DAYS ? c : null;
      }
      return { book: b, parsedDate: displayDate };
    })
    .filter(x => x.parsedDate !== null)
    .sort((a, b) => {
      const af = a.book.featured === 'true' || a.book.featured === true;
      const bf = b.book.featured === 'true' || b.book.featured === true;
      if (af && !bf) return -1;
      if (!af && bf) return 1;
      return (b.parsedDate - a.parsedDate) || ((parseInt(b.book.id, 10) || 0) - (parseInt(a.book.id, 10) || 0));
    })
    .slice(0, VIEW_LIMIT)
    .map(x => x.book)
    .filter(b => !isExcludedFromRecentlyAdded(b));

  const expectedCatalogued = books
    .filter(b => b.collection === RECENTLY_CATALOGUED_WING)
    .map(b => {
      const a = parseAccessionDate(b.accession_no);
      const c = parseAccessionDate(b.cataloged_date);
      if (!c) return null;
      if (a && Math.abs((c - a) / 86400000) < BACKFILL_DAYS) return null;
      return { book: b, parsedDate: c };
    })
    .filter(Boolean)
    .sort((a, b) => (b.parsedDate - a.parsedDate) || ((parseInt(b.book.id, 10) || 0) - (parseInt(a.book.id, 10) || 0)))
    .slice(0, VIEW_LIMIT)
    .map(x => x.book);

  console.log('View membership (accession vs catalogued dates):');
  for (const b of expectedCatalogued) {
    if (!onPage(cat, b)) fail(`${b.id} "${b.title}" should be on Catalogued (top ${VIEW_LIMIT}) but isn't`);
  }
  for (const b of expectedAdded) {
    if (!onPage(added, b)) fail(`${b.id} "${b.title}" should be on Recently Added (top ${VIEW_LIMIT}) but isn't`);
  }
  for (const b of books) {
    const a = parseAccessionDate(b.accession_no);
    const c = parseAccessionDate(b.cataloged_date);
    if (!a || !c) continue; // legacy rows without both dates: skip
    const days = Math.abs((c - a) / 86400000);
    const isBackfill = days >= BACKFILL_DAYS;
    if (isBackfill && onPage(added, b)) fail(`${b.id} "${b.title}" is backfill but shows on Recently Added`);
    if (!isBackfill && onPage(cat, b)) fail(`${b.id} "${b.title}" is a new acquisition but shows on Catalogued`);
  }

  console.log('Cover files (exists + plausible image):');
  let smallWarnings = 0;
  for (const b of books) {
    if (!b.image_url) continue;
    if (b.image_url.endsWith('.svg')) continue; // deliberate placeholders
    const p = path.join(__dirname, '..', 'src', b.image_url.replace(/^\//, ''));
    if (!fs.existsSync(p)) { fail(`${b.id} "${b.title}" image_url missing on disk: ${b.image_url}`); continue; }
    const size = fs.statSync(p).size;
    // <2KB is almost certainly a corrupt/failed download (the 919-byte Parks
    // family); 2-5KB is a low-res legacy thumbnail — count, don't fail.
    if (size < 2000) fail(`${b.id} "${b.title}" cover corrupt (${size} bytes): ${b.image_url}`);
    else if (size < 5000) smallWarnings++;
  }
  if (smallWarnings) console.log(`  ⚠ ${smallWarnings} low-res legacy covers under 5KB (warning only)`);

  console.log('Nav links point where their labels say:');
  const nav = fs.readFileSync(path.join(__dirname, '..', 'src', '_includes', 'components', 'site-header.njk'), 'utf8');
  const navLinks = [...nav.matchAll(/href="([^"]+)"[^>]*>\s*\n?\s*([A-Za-z ]+?)\s*\n?\s*<\/a>/g)];
  for (const [, href, label] of navLinks) {
    const l = label.trim().toLowerCase();
    if (l.includes('catalog') && !href.includes('catalogued')) fail(`nav label "${label.trim()}" links to ${href}`);
    if (l === 'recent' && !href.includes('recently_added')) fail(`nav label "${label.trim()}" links to ${href}`);
  }

  // A stub whose target has moved again is a redirect into a 404: the visitor
  // and Google both land nowhere (Ackermann, id 9, renamed twice — Sep 2026).
  console.log('Redirect stubs exist and land on a built page:');
  const redirects = require('../src/_data/redirects.json');
  const built = url => {
    const p = path.join(SITE, url.replace(/^\//, ''));
    return fs.existsSync(url.endsWith('/') ? path.join(p, 'index.html') : p);
  };
  for (const r of redirects) {
    if (!built(r.out)) fail(`redirect stub not built: ${r.out}`);
    if (!built(r.to)) fail(`redirect ${r.from} points at a page that does not exist: ${r.to}`);
  }

  // Every tag that has a collection page to link to (tagPages.js).
  console.log('Tag links on book pages land on a built collection page:');
  const tagPages = require('../src/_data/tagPages.js')();
  for (const [wing, map] of Object.entries(tagPages)) {
    for (const [tag, url] of Object.entries(map)) {
      if (!built(url)) fail(`tag "${tag}" (${wing}) links to a page that does not exist: ${url}`);
    }
  }

  // A tag links to a collection only when that collection lists the book. Read
  // from the built page: the index already promises it, the template might not.
  console.log('Tag links on book pages land on a page that lists the book:');
  const { tagUrl } = require('./utils/collections-index');
  const htmlByUrl = new Map();
  const htmlOf = url => {
    if (!htmlByUrl.has(url)) {
      htmlByUrl.set(url, built(url) ? fs.readFileSync(path.join(SITE, url.replace(/^\//, '')), 'utf8') : null);
    }
    return htmlByUrl.get(url);
  };
  for (const book of books) {
    for (const tag of (book.tags || '').split(',').map(t => t.trim()).filter(Boolean)) {
      const url = tagUrl(tag, book);
      if (!url) continue;
      const html = htmlOf(url);
      if (html === null) {
        fail(`book ${book.id} tag "${tag}" links to a page that does not exist: ${url}`);
      } else if (!onPage(html, book)) {
        fail(`book ${book.id} tag "${tag}" links to ${url}, which does not list it`);
      }
    }
  }

  const catCount = (cat.match(/View Details/g) || []).length;
  const addedCount = (added.match(/View Details/g) || []).length;
  console.log('---');
  console.log(`Catalogued page: ${catCount} cards · Recently Added: ${addedCount} cards`);
  if (errors === 0) {
    console.log('✅ verify-views PASSED');
  } else {
    console.log(`❌ verify-views FAILED — ${errors} error(s)`);
    process.exit(1);
  }
})();
