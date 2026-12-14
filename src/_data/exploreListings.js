const { getIndex } = require('../../scripts/utils/collections-index');
const { loadCatalogSync } = require('../../scripts/utils/catalog');
const { hasCover, coverSrc } = require('../../scripts/utils/cover-path');

const recencyKey = book => {
  const iso = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '').trim()) ? String(s).trim() : '';
  return iso(book.accession_no) || iso(book.cataloged_date) || '';
};

const newestFirst = (a, b) =>
  recencyKey(b).localeCompare(recencyKey(a)) || (Number(b.id) || 0) - (Number(a.id) || 0);

// Sections for the collections explore page: the art wing's listings from the
// index. Curated shelves are enriched with up to 4 member covers (a shelf strip)
// and the newest book's title/author so every curated row unmistakably reads as
// a collection rather than an individual book listing.
//
// pageCount counts pages, not entries: a term a curated config owns is listed
// in its facet and in the curated group, and both entries link to one page.
module.exports = function() {
  const { listings, pageByUrl, defaultWing } = getIndex();
  const groups = listings[defaultWing];
  const booksById = new Map(loadCatalogSync().data.map(b => [String(b.id), b]));

  const curatedGroup = groups.find(g => g.facet === 'curated');
  const facetGroups = groups.filter(g => g.facet !== 'curated');

  const curated = (curatedGroup ? curatedGroup.items : []).map(item => {
    const page = pageByUrl.get(item.url);
    const members = page && Array.isArray(page.bookIds)
      ? page.bookIds.map(id => booksById.get(String(id))).filter(Boolean).sort(newestFirst)
      : [];

    const covers = [];
    const seen = new Set();
    const pushCover = (src, title) => {
      if (!src || seen.has(src) || covers.length >= 4) return;
      seen.add(src);
      covers.push({ src, alt: title || item.name });
    };

    // Lead with the newest covered member books so the leftmost cover matches
    // the "Latest add" caption when the newest book has a cover.
    for (const b of members) {
      if (hasCover(b)) pushCover(coverSrc(b), b.title);
      if (covers.length >= 4) break;
    }
    if (covers.length === 0 && item.image) {
      pushCover(item.image, item.name);
    }

    const latest = members[0] || null;
    return {
      ...item,
      covers,
      latestBook: latest
        ? {
            title: latest.title || '',
            author: latest.author_full_name || latest.author_last || '',
          }
        : null,
    };
  });

  // Featured curated collections first, then alphabetical by name.
  curated.sort((a, b) => Number(b.featured) - Number(a.featured) || a.name.localeCompare(b.name));

  return {
    groups,
    curated,
    facetGroups,
    pageCount: new Set(groups.flatMap(g => g.items.map(i => i.url))).size,
  };
};
