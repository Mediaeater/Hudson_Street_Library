// .eleventy.js - Updated for new src directory structure
const fs = require("fs");
const path = require("path");
const slugify = require("slugify");
const { loadCatalog, writeMergedCsv, writeCatalogIndexCsv, writeBooksJson, loadWings, clearCatalogCache } = require("./scripts/utils/catalog");
const { coverSrc, hasCover, existingCoverPath, clearCoverCache } = require("./scripts/utils/cover-path");
const { resetIndex, tagUrl, recordLinks } = require("./scripts/utils/collections-index");
const { FACETS } = require("./scripts/utils/tag-vocabulary");
const { verifiedRowDates } = require("./scripts/utils/row-dates");
const { shrinkImages } = require("./scripts/utils/web-images");
const { sanitizeHtml, safeUrl, escapeHtml } = require("./scripts/utils/html-sanitize");

// --- Parse accession date to sortable format ---
// SECURITY: Hardened against ReDoS (OWASP: Input Validation)
// - Limits input length to prevent processing oversized strings
// - Validates character whitelist before any parsing
// - Uses strict regex for each known format (no arbitrary Date.parse fallback)
// - Validates month names explicitly (V8 Date is too lenient)
// - Validates date ranges to reject nonsensical values
const VALID_MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'
];

function parseAccessionDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return null;

  // Limit length to prevent DoS via oversized input
  const MAX_DATE_LENGTH = 50;
  const cleaned = dateStr.trim().slice(0, MAX_DATE_LENGTH);
  if (cleaned.length === 0) return null;

  // Character whitelist: only digits, hyphens, spaces, commas, forward slashes, letters
  if (!/^[0-9\-\/\s,A-Za-z]+$/.test(cleaned)) {
    return null;
  }

  // Handle YYYY-MM-DD format (most common in this dataset)
  // Noon UTC ensures UTC and local-timezone builds produce identical daysDiff
  // and calendar year/month/day readings across all common offsets.
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) {
    const [year, month, day] = cleaned.split('-').map(Number);
    if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    const d = new Date(Date.UTC(year, month - 1, day, 12));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
      return null;
    }
    return d;
  }

  // Handle year-only: "2025", "1998", etc.
  if (/^(19|20)\d{2}$/.test(cleaned)) {
    const year = parseInt(cleaned, 10);
    if (year >= 1900 && year <= 2100) {
      return new Date(Date.UTC(year, 0, 1, 12));
    }
    return null;
  }

  // Handle "Month Day, Year" (e.g., "October 29, 2025")
  const mdy = cleaned.match(/^([A-Za-z]+) (\d{1,2}), (\d{4})$/);
  if (mdy) {
    // Validate month name explicitly -- V8 Date is too lenient with partial matches
    const monthIndex = VALID_MONTHS.indexOf(mdy[1].toLowerCase());
    if (monthIndex === -1) {
      return null;
    }
    const day = parseInt(mdy[2], 10);
    const year = parseInt(mdy[3], 10);
    if (year < 1900 || year > 2100 || day < 1 || day > 31) {
      return null;
    }
    const d = new Date(Date.UTC(year, monthIndex, day, 12));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== monthIndex || d.getUTCDate() !== day) {
      return null;
    }
    return d;
  }

  // Handle "Month Year" (e.g., "December 2024")
  const my = cleaned.match(/^([A-Za-z]+) (\d{4})$/);
  if (my) {
    // Validate month name explicitly
    const monthIndex = VALID_MONTHS.indexOf(my[1].toLowerCase());
    if (monthIndex === -1) {
      return null;
    }
    const year = parseInt(my[2], 10);
    if (year < 1900 || year > 2100) {
      return null;
    }
    return new Date(Date.UTC(year, monthIndex, 1, 12));
  }

  // No fallback to arbitrary Date.parse -- reject unrecognized formats
  return null;
}

function formatAccessionDate(dateStr) {
  if (!dateStr) return '';

  // If already in readable format, return as-is
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return dateStr;
  }

  // Format YYYY-MM-DD to "Month DD, YYYY"
  // Parse as UTC to avoid timezone issues and reject calendar rollovers
  const [year, month, day] = dateStr.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return dateStr;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return dateStr;
  }

  const options = { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' };
  return date.toLocaleDateString('en-US', options);
}

const HTML_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…',
};

function stripHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, ent) => {
      if (ent[0] === '#') {
        const code = ent[1].toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        return Number.isInteger(code) && code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : m;
      }
      return HTML_ENTITIES[ent.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function formatDescription(description, maxLength = 300) {
  if (!description) return '';

  // Strip any existing HTML tags and decode entities
  let cleaned = String(description)
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim();

  // Truncate if too long
  let content = cleaned;
  let wasTruncated = false;

  if (content.length > maxLength) {
    // Find last complete sentence or word boundary before maxLength
    content = content.substring(0, maxLength);
    const lastPeriod = content.lastIndexOf('.');
    const lastSpace = content.lastIndexOf(' ');

    if (lastPeriod > maxLength * 0.7) {
      content = content.substring(0, lastPeriod + 1);
    } else if (lastSpace > 0) {
      content = content.substring(0, lastSpace);
    }

    wasTruncated = true;
  }

  // Convert paragraph breaks to HTML
  // Replace double line breaks with separate paragraphs
  const paragraphs = content
    .split(/\n\n+/)
    .map(para => para.trim())
    .filter(para => para.length > 0);

  // Add ellipsis if truncated (to last paragraph)
  if (wasTruncated && paragraphs.length > 0) {
    paragraphs[paragraphs.length - 1] += '...';
  }

  // Escape HTML before wrapping each paragraph so piping to `| safe` cannot inject raw HTML
  return paragraphs
    .map(para => `<p>${escapeHtml(para)}</p>`)
    .join('');
}

module.exports = function(eleventyConfig) {
  console.log("--- Running Eleventy configuration ---");

  // The build never fetches covers. A page shows the file its row's image_url
  // names, or the placeholder (scripts/utils/cover-path.js).
  // What is missing: node scripts/covers/report.js
  // Add one:         node scripts/covers/attach.js <id> <file-or-url>

  let WINGS = [];
  let DEFAULT_WING = '';
  function refreshWings() {
    WINGS = loadWings();
    DEFAULT_WING = WINGS.find(w => w.isDefault).slug;
  }
  refreshWings();

  // The collections index is memoised for the length of one build. Drop it
  // before each build so --serve sees catalogue and config edits.
  eleventyConfig.on("eleventy.before", () => {
    resetIndex();
    clearCatalogCache();
    clearCoverCache();
    refreshWings();
  });

  // --- HTML & URL sanitization filters ---
  eleventyConfig.addFilter("sanitizeHtml", html => sanitizeHtml(html));
  eleventyConfig.addFilter("safeUrl", url => safeUrl(url));

  // Disable reserved data property checking to allow custom collections
  eleventyConfig.setFreezeReservedData(false);

  // --- Load catalogue data ---
  // Every src/_data/catalog/*.csv (art first), merged, each row stamped with
  // `collection` from its filename. A structural problem in any file throws,
  // failing the build rather than publishing a partial catalogue.
  eleventyConfig.addGlobalData("books", async () => {
    const { data, files, wings } = await loadCatalog();
    files.forEach(f => console.log(`--- catalog: ${f.rows} rows from ${path.relative(__dirname, f.file)} (${f.slug})`));
    console.log(`--- catalog: ${files.length} files, ${data.length} rows, ${wings.length} wings (${wings.filter(w => w.live).length} live)`);
    return data;
  });

  // The rows readers can actually reach. `books` is every row, including wings
  // still being catalogued — book pages build for those so they're ready the
  // moment the wing goes live, but nothing should *advertise* them. Anything
  // outward-facing (sitemaps, feeds) uses this instead.
  eleventyConfig.addGlobalData("publishedBooks", async () => {
    const { data, wings } = await loadCatalog();
    const published = new Set(wings.filter(w => w.isDefault || w.live).map(w => w.slug));
    const rows = data.filter(b => published.has(b.collection));
    const held = data.length - rows.length;
    if (held) console.log(`--- catalog: ${held} row(s) held back from sitemaps — wing not live`);
    return rows;
  });

  // { id: 'YYYY-MM-DD' }: when each row's fields last changed, for sitemap
  // <lastmod>. Read from data/row-dates.json (kept by the pre-commit hook);
  // a row whose fingerprint doesn't match is left out rather than misdated.
  eleventyConfig.addGlobalData("rowDates", async () => {
    const { files } = await loadCatalog();
    const dates = verifiedRowDates(files.map(f => f.file));
    console.log(`--- sitemap: ${Object.keys(dates).length} row(s) with a verified lastmod`);
    return dates;
  });

  // --- Add Slugify Filter ---
  eleventyConfig.addFilter("slugify", function(str) {
    if (!str) return "";
    return slugify(str, {
      lower: true,
      strict: true,
      remove: /["]/g,
    });
  });

  // --- Filter books by same author (excluding current book) ---
  // Same author = same surname AND same first name. Surname alone put Michael
  // Williams in Christopher Williams's "More by" row. A row with no first name
  // (mononyms, collectives) still matches on surname. The title fallback looks
  // for the full name, so "Michael Williams: …" no longer matches any Williams.
  // Pre-normalized index + per-(last,first) memoization shared by both
  // otherBooksByAuthor and countByAuthor eliminates ~5,958 full O(N) scans.
  const normAuthorStr = s => String(s || '').trim().toLowerCase();
  const authorIndexCache = new WeakMap();

  function getAuthorIndex(books) {
    let idx = authorIndexCache.get(books);
    if (idx) return idx;
    const byLast = new Map();
    const titles = new Array(books.length);
    for (let i = 0; i < books.length; i++) {
      const b = books[i];
      const last = normAuthorStr(b.author_last);
      const first = normAuthorStr(b.author_first);
      const entry = { book: b, id: String(b.id), last, first, title: normAuthorStr(b.title) };
      titles[i] = entry;
      if (last) {
        let list = byLast.get(last);
        if (!list) { list = []; byLast.set(last, list); }
        list.push(entry);
      }
    }
    idx = { byLast, titles, queryCache: new Map() };
    authorIndexCache.set(books, idx);
    return idx;
  }

  function getAuthorMatches(books, authorLast, authorFirst) {
    const idx = getAuthorIndex(books);
    const last = normAuthorStr(authorLast);
    const first = normAuthorStr(authorFirst);
    const key = `${last}\0${first}`;
    let matches = idx.queryCache.get(key);
    if (matches) return matches;

    const name = first ? `${first} ${last}` : last;
    const checkTitle = name.length >= 4;
    const matchedSet = new Set();
    const byLastList = idx.byLast.get(last);
    if (byLastList) {
      for (let i = 0; i < byLastList.length; i++) {
        const e = byLastList[i];
        if (!first || !e.first || e.first === first) {
          matchedSet.add(e.book);
        }
      }
    }
    if (checkTitle) {
      for (let i = 0; i < idx.titles.length; i++) {
        const e = idx.titles[i];
        if (!matchedSet.has(e.book) && e.title.includes(name)) {
          matchedSet.add(e.book);
        }
      }
    }
    // Preserve catalog order
    matches = matchedSet.size ? books.filter(b => matchedSet.has(b)) : [];
    idx.queryCache.set(key, matches);
    return matches;
  }

  eleventyConfig.addFilter("otherBooksByAuthor", function(books, authorLast, currentId, authorFirst) {
    if (!books || !authorLast) return [];
    const cid = String(currentId);
    const matches = getAuthorMatches(books, authorLast, authorFirst);
    const out = [];
    for (let i = 0; i < matches.length && out.length < 12; i++) {
      if (String(matches[i].id) !== cid) out.push(matches[i]);
    }
    return out;
  });

  // --- Filter: scope a book list to one wing ---
  // Every browsing surface that belongs to a single wing runs its list through
  // this: `books | inWing(wing)`. A page with no `wing` in its front matter is
  // an art page (the default wing), which is what keeps the existing site
  // unchanged. Surfaces that are deliberately global (search, sitemaps, the
  // JSON API, item-page generation) simply don't call it.
  const wingSliceCache = new WeakMap();
  eleventyConfig.addFilter("inWing", function(books, slug) {
    if (!Array.isArray(books)) return [];
    if (slug === '*') return books; // a config with allWings spans the whole catalogue
    let perWing = wingSliceCache.get(books);
    if (!perWing) {
      perWing = new Map();
      wingSliceCache.set(books, perWing);
    }
    const key = Array.isArray(slug) ? `arr:${slug.join(',')}` : (slug || DEFAULT_WING);
    let cached = perWing.get(key);
    if (cached) return cached;
    // An array names several wings: the art Recently Added page reads
    // ['art', 'ephemera'] so new ephemera objects surface beside new books.
    cached = Array.isArray(slug)
      ? books.filter(b => slug.includes(b.collection))
      : books.filter(b => b.collection === (slug || DEFAULT_WING));
    perWing.set(key, cached);
    return cached;
  });

  // --- Find related books based on metadata (collection_grouping, tags, classification) ---
  // Uses a per-array inverted index (WeakMap) so scoring runs in O(candidates)
  // rather than O(N^2) across all ~3,000 books.
  const BROAD_CATEGORIES = new Set(['photography', 'art', 'magazines']);
  const relatedIndexCache = new WeakMap();

  function getRelatedIndex(books) {
    let idx = relatedIndexCache.get(books);
    if (idx) return idx;
    const byGrouping = new Map();
    const byTag = new Map();
    const byClassification = new Map();
    const byPublisher = new Map();
    const byAuthor = new Map();

    const add = (map, key, bookIdx) => {
      let arr = map.get(key);
      if (!arr) { arr = []; map.set(key, arr); }
      arr.push(bookIdx);
    };

    for (let i = 0; i < books.length; i++) {
      const b = books[i];
      if (b.collection_grouping) add(byGrouping, b.collection_grouping, i);
      if (b.classification) add(byClassification, b.classification, i);
      if (b.publisher) add(byPublisher, b.publisher, i);
      if (b.author_last) add(byAuthor, b.author_last, i);
      if (b.tags) {
        const rawTags = b.tags.toLowerCase().split(',');
        for (let j = 0; j < rawTags.length; j++) {
          const tag = rawTags[j].trim();
          if (tag && !BROAD_CATEGORIES.has(tag)) {
            add(byTag, tag, i);
          }
        }
      }
    }
    idx = { byGrouping, byTag, byClassification, byPublisher, byAuthor };
    relatedIndexCache.set(books, idx);
    return idx;
  }

  eleventyConfig.addFilter("relatedBooks", function(books, currentBook, limit = 12) {
    if (!books || !currentBook) return [];

    const idx = getRelatedIndex(books);
    const currentId = String(currentBook.id);
    const scores = new Map();

    const addPoints = (list, pts) => {
      if (!list) return;
      for (let i = 0; i < list.length; i++) {
        const bi = list[i];
        scores.set(bi, (scores.get(bi) || 0) + pts);
      }
    };

    if (currentBook.collection_grouping) {
      const isBroad = BROAD_CATEGORIES.has(currentBook.collection_grouping.toLowerCase());
      addPoints(idx.byGrouping.get(currentBook.collection_grouping), isBroad ? 3 : 10);
    }

    if (currentBook.tags) {
      const seenCurrentTags = new Set();
      const rawTags = currentBook.tags.toLowerCase().split(',');
      for (let j = 0; j < rawTags.length; j++) {
        const tag = rawTags[j].trim();
        if (tag && !BROAD_CATEGORIES.has(tag) && !seenCurrentTags.has(tag)) {
          seenCurrentTags.add(tag);
          addPoints(idx.byTag.get(tag), 2);
        }
      }
    }

    if (currentBook.classification) addPoints(idx.byClassification.get(currentBook.classification), 3);
    if (currentBook.publisher) addPoints(idx.byPublisher.get(currentBook.publisher), 2);
    if (currentBook.author_last) addPoints(idx.byAuthor.get(currentBook.author_last), 1);

    const scored = [];
    for (const [bi, score] of scores) {
      if (score < 4) continue;
      const b = books[bi];
      if (String(b.id) === currentId) continue;
      scored.push({ book: b, score, idx: bi, author: b.author_last });
    }

    // Sort by score descending, preserving catalog order on ties
    scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

    // Filter for diversity - limit to 2 books per author in related section
    const authorCounts = {};
    const diverseResults = [];
    for (const item of scored) {
      const author = item.author || 'unknown';
      authorCounts[author] = (authorCounts[author] || 0) + 1;

      if (authorCounts[author] <= 2) {
        diverseResults.push(item.book);
      }

      if (diverseResults.length >= limit) break;
    }

    return diverseResults;
  });

  // --- Load collection-matcher helpers ---
  const { matchesCollection, assignSection } = require('./scripts/utils/collection-matcher');

  // --- Filter: books that belong to a collection (by config) ---
  eleventyConfig.addFilter("booksInCollection", function(books, collectionConfig) {
    if (!books || !collectionConfig) return [];
    // A page from the collections index already knows its members.
    if (collectionConfig.bookIds) {
      const ids = new Set(collectionConfig.bookIds);
      return books.filter(b => ids.has(b.id));
    }
    return books.filter(b => matchesCollection(b, collectionConfig));
  });

  // --- Filters for the collection page masthead and breadcrumb ---
  // facetLabel: 'theme' -> 'Themes'; '' for a curated page, which has no facet.
  eleventyConfig.addFilter("facetLabel", id => (FACETS.find(f => f.id === id) || {}).label || '');
  // nonDefaultWing: the wing object for a slug, or null for the default wing,
  // whose collections sit under /collection-explore.html rather than a landing page.
  eleventyConfig.addFilter("nonDefaultWing", slug => WINGS.find(w => w.slug === slug && !w.isDefault) || null);

  // --- Filter: the collection page a book's tag links to, '' when none lists the book ---
  eleventyConfig.addFilter("tagUrl", (tag, book) => tagUrl(tag, book));
  // --- Filter: a book's record terms as [{rule, label, url}]; url is '' when no page lists the book ---
  eleventyConfig.addFilter("recordLinks", book => recordLinks(book));

  // --- Filter: group books into sections per config ---
  eleventyConfig.addFilter("groupBySections", function(books, collectionConfig) {
    if (!books) return [];
    // No sections: one unlabelled group, so the page prints no heading.
    if (!collectionConfig.sections || !collectionConfig.sections.length) {
      return books.length ? [{ label: null, books: [...books] }] : [];
    }
    const sections = collectionConfig.sections.map(s => ({ ...s, books: [] }));
    const otherSection = { label: 'Other', books: [] };

    books.forEach(b => {
      const label = assignSection(b, collectionConfig);
      if (!label) {
        otherSection.books.push(b);
        return;
      }
      const target = sections.find(s => s.label === label) || otherSection;
      target.books.push(b);
    });

    const result = sections.filter(s => s.books.length > 0);
    if (otherSection.books.length > 0) result.push(otherSection);
    return result;
  });

  // --- Filter: sort books per collection config ---
  eleventyConfig.addFilter("sortBooks", function(books, sortBy) {
    if (!books) return [];
    const list = [...books];
    const issueNum = b => {
      const m = (b.title || '').match(/(?:Issue|No\.?|N°|#)\s*#?\s*(\d+)/i);
      return m ? parseInt(m[1], 10) : 0;
    };
    const byTitle = (a,b) => (a.title||'').localeCompare(b.title||'');
    if (sortBy === 'issueNumberDesc') return list.sort((a,b) => issueNum(b) - issueNum(a) || byTitle(a,b));
    if (sortBy === 'issueNumberAsc') return list.sort((a,b) => issueNum(a) - issueNum(b) || byTitle(a,b));
    if (sortBy === 'publicationYearDesc') return list.sort((a,b) => (parseInt(b.publication_year,10)||0) - (parseInt(a.publication_year,10)||0));
    // Catalogue order reversed: the latest rows entered lead the page.
    if (sortBy === 'newestFirst') return list.reverse();
    if (sortBy === 'titleAsc') return list.sort((a,b) => (a.title||'').localeCompare(b.title||''));
    if (sortBy === 'authorAsc') return list.sort((a,b) => (a.author_last||'').localeCompare(b.author_last||'') || (a.title||'').localeCompare(b.title||''));
    return list;
  });

  // --- Filter: move books without cover images to the end (stable) ---
  eleventyConfig.addFilter("coversFirst", function(books) {
    if (!books) return [];
    return [...books.filter(b => hasCover(b)), ...books.filter(b => !hasCover(b))];
  });

  // --- Count books by author ---
  eleventyConfig.addFilter("countByAuthor", function(books, authorLast, currentId, authorFirst) {
    if (!books || !authorLast) return 0;
    const cid = String(currentId);
    const matches = getAuthorMatches(books, authorLast, authorFirst);
    let count = 0;
    for (let i = 0; i < matches.length; i++) {
      if (String(matches[i].id) !== cid) count++;
    }
    return count;
  });

  // --- Filter books by accession/catalog date ---
  // Returns NEW acquisitions (not backfill), sorted by when cataloged (most recent first)
  eleventyConfig.addFilter("recentlyAdded", function(books, limit) {
    if (!books) return [];

    // Filter books with valid dates
    // Use cataloged_date if available AND recent (within 7 days of accession_no)
    // Otherwise use accession_no (traditional behavior)
    const booksWithDates = books.map(b => {
      const accessionDate = parseAccessionDate(b.accession_no);
      const catalogedDate = parseAccessionDate(b.cataloged_date);

      // Determine which date to use
      let displayDate = accessionDate;

      // If both dates exist and cataloged is within 7 days of accession,
      // this is a "new" book cataloged promptly -> use cataloged date
      if (accessionDate && catalogedDate) {
        const daysDiff = Math.abs((catalogedDate - accessionDate) / (1000 * 60 * 60 * 24));
        if (daysDiff < 7) {
          displayDate = catalogedDate;
        } else {
          // This is backfill (cataloged 7+ days after acquisition) - exclude from "Recently Added"
          displayDate = null;
        }
      }

      return {
        ...b,
        parsedDate: displayDate
      };
    }).filter(b => b.parsedDate !== null);

    // Sort by featured first, then by parsed date (descending - most recent first)
    const sorted = booksWithDates.sort((a, b) => {
      // Featured books come first
      const aFeatured = a.featured === 'true' || a.featured === true;
      const bFeatured = b.featured === 'true' || b.featured === true;

      if (aFeatured && !bFeatured) return -1;
      if (!aFeatured && bFeatured) return 1;

      // Within same featured status, sort by date, then id descending
      return (b.parsedDate - a.parsedDate) || ((parseInt(b.id, 10) || 0) - (parseInt(a.id, 10) || 0));
    });

    // Return limited or all
    return limit ? sorted.slice(0, limit) : sorted;
  });

  // --- Filter books by cataloged date (backfill work) ---
  // Returns books cataloged recently but acquired earlier (library digitization work)
  // Also the wing-page fallback (wings.njk): a wing whose books entered the
  // digital catalogue from the shelf has blank accession_no, so recentlyAdded
  // is empty there and every dated row passes the backfill test below.
  eleventyConfig.addFilter("recentlyCatalogued", function(books, limit) {
    if (!Array.isArray(books)) return [];

    // Filter for backfill: cataloged_date exists AND either there's no
    // accession_no on record (a catalogued copy with no formal accession
    // event — e.g. a second copy, or a completed legacy stub) or it's at
    // least 7 days before cataloged_date (i.e. not cataloged the same day
    // as acquired).
    const backfillBooks = books.map(b => {
      const accessionDate = parseAccessionDate(b.accession_no);
      const catalogedDate = parseAccessionDate(b.cataloged_date);

      if (!catalogedDate) return null;

      if (!accessionDate) {
        return { ...b, parsedDate: catalogedDate, daysSinceAcquisition: null };
      }

      const daysDiff = Math.abs((catalogedDate - accessionDate) / (1000 * 60 * 60 * 24));

      // This is backfill if cataloged at least 7 days after acquisition
      // (books cataloged within a week are considered "new acquisitions")
      if (daysDiff >= 7) {
        return {
          ...b,
          parsedDate: catalogedDate,
          daysSinceAcquisition: Math.floor(daysDiff)
        };
      }

      return null;
    }).filter(b => b !== null);

    // Sort by cataloged date (most recently cataloged first). Same-day
    // batches tie on date, so break ties by id descending — newest records
    // first, or the latest catalogue work lands at the bottom of the page.
    const sorted = backfillBooks.sort((a, b) => {
      return (b.parsedDate - a.parsedDate) || (parseInt(b.id) - parseInt(a.id));
    });

    // Return limited or all
    return limit ? sorted.slice(0, limit) : sorted;
  });

  // --- Filter books by accession date (simple chronological, no featured sorting) ---
  // For cataloging/accessioning changelog
  eleventyConfig.addFilter("recentlyAccessioned", function(books, limit) {
    if (!books) return [];

    // Filter books with valid accession dates and parse them
    const booksWithDates = books.map(b => ({
      ...b,
      parsedDate: parseAccessionDate(b.accession_no)
    })).filter(b => b.parsedDate !== null);

    // Sort purely by date (descending - most recent first)
    const sorted = booksWithDates.sort((a, b) => {
      return b.parsedDate - a.parsedDate;
    });

    // Return limited or all
    return limit ? sorted.slice(0, limit) : sorted;
  });

  // --- Format accession date for display ---
  eleventyConfig.addFilter("formatAccessionDate", formatAccessionDate);

  // --- Remove trailing slash from URLs ---
  eleventyConfig.addFilter("removeTrailingSlash", function(url) {
    if (!url) return '';
    return url.replace(/\/$/, '');
  });

  // --- Thousands separator, for counts shown in prose ---
  // A bare "1929" in running text reads as a year.
  eleventyConfig.addFilter("commafy", function(n) {
    const num = Number(n);
    return Number.isFinite(num) ? num.toLocaleString('en-US') : n;
  });

  // --- Cover image src, and whether the library actually holds one ---
  // Both live in scripts/utils/cover-path.js, shared with the /data/books.json
  // generator so the endpoint and the page can't disagree about where a cover
  // is. generateCoverPath is existence-checked: it returns the placeholder
  // rather than a path that 404s (744 rows had no cover as of Sept 2026, and
  // every one of them used to emit a broken request before the templates'
  // onerror could swap the placeholder in). hasCover lets a template style the
  // placeholder, which is what that onerror handler used to do on arrival.
  eleventyConfig.addFilter("generateCoverPath", coverSrc);
  eleventyConfig.addFilter("hasCover", hasCover);
  // For the image sitemap: the cover path, or '' when the library holds none.
  eleventyConfig.addFilter("coverFile", book => existingCoverPath(book));
  // A URL made safe for an XML text node: percent-encoded, & escaped.
  // The news.json date of the article at `url`, or '' when none links to it.
  eleventyConfig.addFilter("newsDate", (news, url) => ((news || []).find(n => n.link === url) || {}).date || "");
  eleventyConfig.addFilter("xmlUrl", url => encodeURI(String(url)).replace(/&/g, "&amp;"));

  // --- Plain text from an HTML description, for meta tags / JSON-LD ---
  // Catalogue descriptions are HTML (<p class="mt-6">, <em>); any text-only
  // surface must strip tags and decode HTML entities BEFORE truncating so
  // markup and entities never print literally in JSON-LD or snippets.
  eleventyConfig.addFilter("stripHtml", stripHtml);

  // --- Safe JSON string literal for <script type="application/ld+json"> ---
  // Produces a quoted JSON string with `"`, `\`, and control chars properly
  // escaped (unlike Nunjucks `| escape`, which emits HTML entities). Escapes
  // `<` as `\u003c` so a value can never close the surrounding <script> tag.
  eleventyConfig.addFilter("jsonString", function(value) {
    return JSON.stringify(String(value ?? '')).replace(/</g, '\\u003c');
  });

  // --- Format and truncate descriptions with paragraph support ---
  eleventyConfig.addFilter("formatDescription", formatDescription);

  // --- Brand-guide plates ---
  // The identity guidelines live as design-canvas artboards in
  // src/identity/brand-guide/*.dc.html (one file per page, fixed 794x1123
  // roots, inline styles). This inlines a plate's root markup into a page:
  // strips the canvas wrapper (<x-dc>, <helmet> font/body rules; the host
  // page supplies both) and points the avatar images at their published
  // location. The sources themselves are ignored below, so /identity/ is
  // the only place they render.
  eleventyConfig.addShortcode("brandPlate", function(name) {
    const raw = fs.readFileSync(
      path.join(__dirname, "src/identity/brand-guide", `${name}.dc.html`),
      "utf8"
    );
    const body = raw.match(/<x-dc>([\s\S]*)<\/x-dc>/);
    if (!body) throw new Error(`brandPlate: no <x-dc> root in ${name}.dc.html`);
    return body[1]
      .replace(/<helmet>[\s\S]*?<\/helmet>/, "")
      .replace(/src="(hsl-avatar-[^"]+)"/g, 'src="/identity/avatar/$1"')
      .trim();
  });

  // --- Passthrough Copy for assets ---
  // Copy entire assets directory (images, js, css)
  eleventyConfig.addPassthroughCopy("src/assets");

  // Identity artefacts: avatars served at /identity/avatar/. The stationery
  // page (src/identity/stationery/index.html) is an ordinary template since
  // Aug 2026 — it includes the site header and footer.
  eleventyConfig.addPassthroughCopy("src/identity/avatar");

  // Copy data files for search functionality.
  // cms/data/books.csv is an alias of the art wing, kept at its public path
  // (documented in api-documentation.njk and .well-known/api-catalog) for one
  // release after the Oct 2026 rename of books.csv to catalog/art.csv, so the
  // live page and cached clients keep working. The client-rendered catalog
  // pages fetch the merged, collection-stamped cms/data/catalog.csv written
  // below.
  eleventyConfig.addPassthroughCopy({"src/_data/catalog/art.csv": "cms/data/books.csv"});
  // directories.output is the real output dir, --output included; dir.output
  // is the configured one.
  eleventyConfig.on("eleventy.after", ({ dir, directories }) => {
    const outDir = (directories && directories.output) || dir.output;
    const out = writeMergedCsv(path.join(outDir, "cms", "data", "catalog.csv"));
    console.log(`--- catalog: wrote ${path.relative(__dirname, out.file)} (${out.bytes} bytes)`);
    // The browse pages fetch this instead of catalog.csv: the columns they use
    // and a short plain-text description, about a quarter of the size.
    const index = writeCatalogIndexCsv(path.join(outDir, "cms", "data", "catalog-index.csv"));
    console.log(`--- catalog: wrote ${path.relative(__dirname, index.file)} (${index.bytes} bytes)`);
    // /data/books.json — the public JSON endpoint documented on
    // /api-documentation/ and listed in .well-known/api-catalog. Generated here
    // for the same reason catalog.csv is: it was a checked-in snapshot copied
    // out of data/, and by Sept 2026 it was serving 1586 rows of Nov 2025 data
    // with cover paths that no longer existed. There is no source file now.
    const json = writeBooksJson(path.join(outDir, "data", "books.json"));
    console.log(`--- catalog: wrote ${path.relative(__dirname, json.file)} (${json.rows} rows, ${json.bytes} bytes)`);
  });
  // Replace oversized images in the output with web-sized copies, same paths
  // (scripts/utils/web-images.js). Build only: --serve reads src/assets
  // straight from disk, so there is nothing in the output to shrink.
  // HSL_SKIP_WEB_IMAGES=1 skips it for builds that only inspect the HTML.
  eleventyConfig.on("eleventy.after", async ({ dir, directories, runMode }) => {
    if (runMode !== "build" || process.env.HSL_SKIP_WEB_IMAGES) return;
    const outDir = (directories && directories.output) || dir.output;
    const mb = n => (n / 1e6).toFixed(0);
    const s = await shrinkImages({ outDir: path.join(outDir, "assets", "images") });
    console.log(`--- images: ${s.resized} of ${s.files} shipped web-sized (${s.encoded} newly checked), ${mb(s.bytesBefore)} MB -> ${mb(s.bytesAfter)} MB`);
    for (const rel of s.unreadable) console.warn(`--- images: unreadable, shipped as is: ${rel}`);
  });
  eleventyConfig.addPassthroughCopy({"src/_data/news.json": "cms/data/news.json"});
  // The repo's data/ folder holds build inputs and working files
  // (row-dates.json and others). None is fetched by a page, so it is not
  // copied to the site. _site/data/books.json is written by the
  // eleventy.after hook above.

  // Favicon files
  eleventyConfig.addPassthroughCopy({"src/favicon.ico": "favicon.ico"});
  eleventyConfig.addPassthroughCopy({"src/favicon-16x16.png": "favicon-16x16.png"});
  eleventyConfig.addPassthroughCopy({"src/favicon-32x32.png": "favicon-32x32.png"});
  eleventyConfig.addPassthroughCopy({"src/apple-touch-icon.png": "apple-touch-icon.png"});
  eleventyConfig.addPassthroughCopy({"src/android-chrome-192x192.png": "android-chrome-192x192.png"});
  eleventyConfig.addPassthroughCopy({"src/android-chrome-512x512.png": "android-chrome-512x512.png"});

  // Copy CNAME for GitHub Pages
  eleventyConfig.addPassthroughCopy("CNAME");

  // Copy .nojekyll to prevent Jekyll processing
  eleventyConfig.addPassthroughCopy(".nojekyll");

  // Copy _headers for Netlify/Cloudflare Pages (RFC 9727 API discovery)
  eleventyConfig.addPassthroughCopy({"src/_headers": "_headers"});

  // --- Keep build artifacts off the public site ---
  // These were being published as real pages: BOOK-TEMPLATE shipped its
  // placeholders ([BOOK TITLE], [IMAGE_PATH]) to production, and the READMEs
  // are developer notes. Nothing links to any of them.
  eleventyConfig.ignores.add("src/books/templates/**");
  // book1.html is an unfilled "Book Detail" scaffold (news-pipeline generalDir), not a book.
  eleventyConfig.ignores.add("src/books/general/book1.html");
  // Identity sources: the brand-guide artboards are inlined into /identity/
  // by the brandPlate shortcode and should not build as standalone pages.
  eleventyConfig.ignores.add("src/identity/brand-guide/**");
  eleventyConfig.ignores.add("src/**/README.md");
  // Demo / WIP pages that should not be published to _site/
  eleventyConfig.ignores.add("src/browse-gallery-demo.html");
  eleventyConfig.ignores.add("src/discover.html");

  // --- Define Input/Output Directories ---
  return {
    dir: {
      input: "src",
      output: "_site",
      includes: "_includes",
      layouts: "_includes/layouts",
      data: "_data"
    },
    markdownTemplateEngine: "njk",
    htmlTemplateEngine: "njk",
    dataTemplateEngine: "njk",
    templateFormats: ["njk", "html", "liquid", "md"]
  };
};

// Export internal functions for testing
module.exports.parseAccessionDate = parseAccessionDate;
module.exports.formatAccessionDate = formatAccessionDate;
module.exports.stripHtml = stripHtml;
module.exports.formatDescription = formatDescription;