#!/usr/bin/env node
'use strict';

/**
 * Import a vinyl library CSV into Hudson Street Library's vinyl wing:
 *   - src/_data/catalog/vinyl.csv (strict 37-column schema)
 *   - src/_data/vinylMeta.json    (keyed by record id: catalogue_no, country,
 *                                  format, discs, speed_rpm, edition, one_sided,
 *                                  identifiers, sides/tracklist)
 *
 * Usage:
 *   node scripts/import-vinyl-csv.js <path-to-vinyl.csv>
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const { stringify } = require('csv-stringify/sync');

const ROOT = path.resolve(__dirname, '..');
const OUT_CSV = path.join(ROOT, 'src', '_data', 'catalog', 'vinyl.csv');
const OUT_META = path.join(ROOT, 'src', '_data', 'vinylMeta.json');

const CANONICAL_HEADER = [
  'id', 'author_last', 'author_first', 'author_full_name', 'title',
  'publisher', 'publication_year', 'height_cm', 'width_cm', 'depth_cm',
  'binding', 'page_count', 'edition_printrun', 'isbn_asin', 'editor',
  'contributors', 'is_signed_inscribed', 'designer', 'description',
  'artist_url', 'publisher_url', 'collection_grouping', 'tags',
  'classification', 'bisac', 'lcc', 'location', 'accession_no',
  'featured', 'image_url', 'price', 'weight_g', 'language',
  'num_images', 'notes', 'custom_page_url', 'cataloged_date',
];

// Known solo real-person artists whose names split into first + last.
// Groups, aliases, compilations, and vs/feat. splits stay in author_last only.
const SOLO_PEOPLE = new Map([
  ['Colonel Abrams', ['Colonel', 'Abrams']],
  ['Claudia Brücken', ['Claudia', 'Brücken']],
  ['Timo Maas', ['Timo', 'Maas']],
  ['Etienne de Crécy', ['Etienne', 'de Crécy']],
  ['Gary Numan', ['Gary', 'Numan']],
  ['Nitin Sawhney', ['Nitin', 'Sawhney']],
]);

const GENRE_MAP = new Map([
  ['breakbeat', ['Breakbeat']],
  ['garage house', ['Garage House', 'House']],
  ['downtempo', ['Downtempo']],
  ['drum n bass', ['Drum n Bass']],
  ['synth-pop', ['Synth-Pop']],
  ['post-punk', ['Post-Punk']],
  ["children's", ["Children's Music"]],
  ['house', ['House']],
  ['new wave', ['New Wave']],
  ['progressive house', ['Progressive House', 'House']],
  ['trance', ['Trance']],
  ['funk edits', ['Funk', 'Edits']],
  ['microhouse', ['Microhouse', 'House']],
  ['tech house', ['Tech House', 'House']],
  ['big beat', ['Big Beat']],
  ['minimal', ['Minimal']],
  ['disco', ['Disco']],
  ['funk', ['Funk']],
  ['latin freestyle', ['Latin Freestyle']],
  ['electro', ['Electro']],
  ['latin soul bootleg', ['Latin Soul', 'Bootleg']],
  ['deep house', ['Deep House', 'House']],
  ['techno', ['Techno']],
  ['future jazz', ['Future Jazz']],
  ['trip hop', ['Trip Hop']],
  ['filter', ['Filter House', 'House']],
  ['disco house', ['Disco', 'House']],
  ['italo disco', ['Italo Disco', 'Disco']],
  ['hip hop', ['Hip Hop']],
  ['french touch', ['French Touch']],
  ['asian underground', ['Asian Underground']],
  ['holiday', ['Holiday']],
  ['post-punk edits', ['Post-Punk', 'Edits']],
  ['breaks', ['Breaks']],
]);

function splitArtist(artist) {
  const clean = (artist || '').trim();
  if (SOLO_PEOPLE.has(clean)) {
    const [first, last] = SOLO_PEOPLE.get(clean);
    return { first, last, full: clean };
  }
  return { first: '', last: clean, full: clean };
}

function classifyRecord(row) {
  const fmt = (row.format || '').trim();
  const edition = (row.edition || '').toLowerCase();
  if (edition.includes('soundtrack')) return 'Soundtrack';
  if (edition.includes('test pressing')) return 'Test Pressing';
  if (edition.includes('compilation')) return 'Compilation';
  if (fmt === '7"') return '7-inch';
  if (fmt === '10"') return '10-inch';
  if (fmt === '12"') return '12-inch';
  if (/^(\d+x)?lp$/i.test(fmt)) return 'Album';
  return '12-inch';
}

function dimensionsFor(format) {
  const fmt = (format || '').trim();
  if (fmt === '7"') return ['17.8', '17.8'];
  if (fmt === '10"') return ['25.4', '25.4'];
  return ['31.5', '31.5'];
}

function formatBinding(row) {
  const fmt = (row.format || '').trim().replace(/(\d+)xLP/i, '$1×LP');
  const parts = [`${fmt} vinyl`];
  const rpm = (row.speed_rpm || '').trim();
  if (rpm) {
    if (/^\d+$/.test(rpm)) parts.push(`${rpm} RPM`);
    else if (/^A \d+ \/ B \d+$/i.test(rpm)) parts.push(`${rpm} RPM`);
    else parts.push(rpm);
  }
  if ((row.edition || '').toLowerCase().includes('one-sided')) {
    parts.push('one-sided');
  }
  return parts.join(', ');
}

function buildTags(row, classification) {
  const tags = new Set(['Vinyl']);
  const edition = (row.edition || '').toLowerCase();
  const fmt = (row.format || '').trim();

  if (edition.includes('white label')) tags.add('White Label');
  if (edition.includes('test pressing')) tags.add('Test Pressing');
  if (edition.includes('unofficial')) tags.add('Unofficial');
  if (edition.includes('bootleg') || (row.genre || '').toLowerCase().includes('bootleg') || (edition.includes('unofficial') && fmt === '12"')) {
    tags.add('Bootleg');
  }
  if (edition.includes('promo')) tags.add('Promo');
  if (edition.includes('one-sided')) tags.add('One-Sided');
  if (edition.includes('reissue')) tags.add('Reissue');
  if (edition.includes('limited')) tags.add('Limited Edition');
  if (edition.includes('compilation') && /^(\d+x)?lp$/i.test(fmt)) tags.add('Album');
  if (classification !== '12-inch' && fmt === '12"') tags.add('12-inch');

  const rawGenres = (row.genre || '').split('/').map(s => s.trim()).filter(Boolean);
  for (const g of rawGenres) {
    const mapped = GENRE_MAP.get(g.toLowerCase());
    if (mapped) mapped.forEach(t => tags.add(t));
    else tags.add(g);
  }

  const country = (row.country || '').trim();
  if (country) tags.add(country);

  return Array.from(tags).join(', ');
}

function parseTracklist(tracklistStr) {
  const raw = (tracklistStr || '').trim();
  if (!raw) return [];
  const items = raw.split(/\s*\|\s*/).filter(Boolean);
  const sides = [];
  const sideMap = new Map();

  for (const item of items) {
    // Match "A. Title [6:17]", "A1. Artist - Title [5:08]", "Lowside. ...", "Powerside 1. ..."
    const m = item.match(/^([A-Za-z]+(?:\s*\d+)?)\.\s*(.+)$/);
    let pos = '';
    let body = item;
    if (m) {
      pos = m[1].trim();
      body = m[2].trim();
    }
    let duration = '';
    const durMatch = body.match(/\s*\[(\d+:\d{2})\]\s*$/);
    if (durMatch) {
      duration = durMatch[1];
      body = body.slice(0, durMatch.index).trim();
    }

    // Group into side key: "A1" -> "Side A", "B" -> "Side B", "Lowside" -> "Lowside", "Powerside 1" -> "Powerside"
    let sideLabel = 'Tracks';
    if (/^[A-F]\d*$/i.test(pos)) {
      sideLabel = `Side ${pos[0].toUpperCase()}`;
    } else if (/^([A-Za-z]+)\s*\d*$/.test(pos)) {
      sideLabel = pos.replace(/\s*\d+$/, '');
    }

    if (!sideMap.has(sideLabel)) {
      const group = { side: sideLabel, tracks: [] };
      sideMap.set(sideLabel, group);
      sides.push(group);
    }
    sideMap.get(sideLabel).tracks.push({ pos, title: body, duration });
  }
  return sides;
}

function extractContributors(row, sides) {
  const artist = (row.artist || '').trim();
  const list = [];
  if (artist === 'Various') {
    const seen = new Set();
    for (const s of sides) {
      for (const t of s.tracks) {
        const dash = t.title.indexOf(' - ');
        if (dash !== -1) {
          const trackArtist = t.title.slice(0, dash).trim();
          if (trackArtist && !seen.has(trackArtist)) {
            seen.add(trackArtist);
            list.push(trackArtist);
          }
        }
      }
    }
  }
  return list.join('; ');
}

function cleanPublicNotes(row) {
  const parts = [];
  const identifiers = (row.identifiers || '').trim();
  if (identifiers) parts.push(identifiers);

  const rawNotes = (row.notes || '').trim();
  if (rawNotes) {
    // Strip DJ/BPM/tempo-only sentences while keeping pressing, credit, and discographic notes.
    const sentences = rawNotes.split(/(?<=\.)\s+/).filter(Boolean);
    const kept = sentences.filter(s => {
      const lower = s.toLowerCase();
      if (/\bbpm\b/.test(lower)) return false;
      if (/double or half time|in double time|in half time|tempo drifts|not for beatmatching|may feel like \d+|original is \d+/.test(lower)) return false;
      if (/median \$/.test(lower)) return false;
      return true;
    });
    if (kept.length) parts.push(kept.join(' '));
  }
  return parts.join('\n');
}

function main() {
  const inputPath = process.argv[2];
  if (!inputPath) {
    console.error('Usage: node scripts/import-vinyl-csv.js <path-to-vinyl.csv>');
    process.exit(1);
  }
  const content = fs.readFileSync(inputPath, 'utf8');
  const rows = parse(content, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: false,
  });

  const csvRows = [CANONICAL_HEADER];
  const meta = {};
  const today = new Date().toISOString().slice(0, 10);

  for (const row of rows) {
    const recNo = parseInt(row.record_no, 10);
    if (!Number.isInteger(recNo)) {
      throw new Error(`Invalid record_no: ${row.record_no}`);
    }
    const id = String(150000 + recNo);
    const { first, last, full } = splitArtist(row.artist);
    const classification = classifyRecord(row);
    const [heightCm, widthCm] = dimensionsFor(row.format);
    const binding = formatBinding(row);
    const tags = buildTags(row, classification);
    const sides = parseTracklist(row.tracklist);
    const contributors = extractContributors(row, sides);
    const notes = cleanPublicNotes(row);
    const year = /^\d{4}$/.test((row.year || '').trim()) ? row.year.trim() : '';
    const edition = (row.edition || '').trim();
    const country = (row.country || '').trim();
    const editionPrintrun = [edition, country].filter(Boolean).join(' · ');

    const record = {
      id,
      author_last: last,
      author_first: first,
      author_full_name: full,
      title: (row.title || '').trim(),
      publisher: (row.label || '').trim(),
      publication_year: year,
      height_cm: heightCm,
      width_cm: widthCm,
      depth_cm: '',
      binding,
      page_count: '',
      edition_printrun: editionPrintrun,
      isbn_asin: '',
      editor: '',
      contributors,
      is_signed_inscribed: 'false',
      designer: '',
      description: '',
      artist_url: '',
      publisher_url: '',
      collection_grouping: 'Vinyl',
      tags,
      classification,
      bisac: '',
      lcc: '',
      location: 'Hudson Street Library, NYC',
      accession_no: '',
      featured: '',
      image_url: '',
      price: '',
      weight_g: '',
      language: '',
      num_images: '',
      notes,
      custom_page_url: '',
      cataloged_date: today,
    };

    csvRows.push(CANONICAL_HEADER.map(col => record[col]));

    meta[id] = {
      catalogue_no: (row.catalogue_no || '').trim(),
      country,
      format: (row.format || '').trim(),
      discs: row.discs ? parseInt(row.discs, 10) : 1,
      speed_rpm: (row.speed_rpm || '').trim(),
      edition,
      one_sided: edition.toLowerCase().includes('one-sided'),
      identifiers: (row.identifiers || '').trim(),
      sides,
    };
  }

  fs.writeFileSync(OUT_CSV, stringify(csvRows, { quoted: true }), 'utf8');
  fs.writeFileSync(OUT_META, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  console.log(`Imported ${rows.length} vinyl records -> ${path.relative(ROOT, OUT_CSV)} and ${path.relative(ROOT, OUT_META)}`);
}

main();
