#!/usr/bin/env node

/**
 * Classification to Tags Mapper
 *
 * Converts structured Classification field data → standardized tags
 * for books that have classifications but no tags.
 *
 * Classification format: Semicolon-separated hierarchical values
 * Example: "Photography; Individual Photographers; General Monographs"
 *
 * Tag format: Lowercase, comma-separated, no redundancy
 * Example: "individual-photographers, monograph"
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline/promises');
const csv = require('csv-parse/sync');
const { stringify } = require('csv-stringify/sync');
const CSVHandler = require('./utils/csv-handler');
const { resolveWing, wingFile } = require('./utils/catalog');

/**
 * Parse classification string and convert to tags
 * @param {string} classification - Semicolon-separated classification
 * @returns {string[]} - Array of tag strings
 */
function classificationToTags(classification) {
  if (!classification || !classification.trim()) {
    return [];
  }

  const tags = [];
  const parts = classification.split(';').map(p => p.trim()).filter(Boolean);

  parts.forEach(part => {
    // Skip generic "Photography" - too broad
    if (part === 'Photography') {
      return;
    }

    // Handle common patterns
    const normalized = part
      .toLowerCase()
      .replace(/^photography[;:\s]+/i, '') // Remove "Photography: " prefix
      .replace(/\s+/g, '-') // Spaces to hyphens
      .replace(/,/g, '') // Remove commas
      .trim();

    if (normalized && !tags.includes(normalized)) {
      tags.push(normalized);
    }
  });

  return tags;
}

/**
 * Simplify classification-derived tags
 * @param {string[]} tags - Raw tags from classification
 * @returns {string[]} - Simplified tags
 */
function simplifyTags(tags) {
  const simplified = [];

  const mappings = {
    'individual-photographers': 'photographer',
    'individual-photographer-monographs': 'photographer-monograph',
    'individual-photographer-monograph-photography': 'photographer-monograph',
    'individual-artist-monographs': 'artist-monograph',
    'individual-artist-book': 'artist-book',
    'general-monographs': 'monograph',
    'photobooks': 'photobook',
    'music-photography': 'music',
    'fashion-photography': 'fashion',
    'artist-book': 'artist-book',
    'exhibition-catalog': 'exhibition-catalog',
    'surveillance-index': 'surveillance'
  };

  tags.forEach(tag => {
    const mapped = mappings[tag] || tag;
    if (!simplified.includes(mapped)) {
      simplified.push(mapped);
    }
  });

  return simplified;
}

/**
 * Parse CLI args: optional --wing <slug> (defaults to 'art')
 */
function parseArgs(argv) {
  let wingSlug = 'art';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--wing') {
      if (!argv[i + 1]) {
        throw new Error('--wing requires a wing slug');
      }
      wingSlug = argv[++i];
    }
  }
  return { wingSlug };
}

/**
 * Main function
 */
async function main() {
  const { wingSlug } = parseArgs(process.argv.slice(2));
  const wing = resolveWing(wingSlug);
  const targetCsv = wingFile(wing);
  const displayPath = path.relative(process.cwd(), targetCsv);

  console.log('Classification → Tags Mapper');
  console.log('================================\n');

  // Read wing CSV
  console.log(`Reading ${displayPath}...`);
  const csvContent = fs.readFileSync(targetCsv, 'utf-8');
  const books = csv.parse(csvContent, {
    columns: true,
    skip_empty_lines: true
  });

  console.log(`Total books: ${books.length}\n`);

  // Find books with classification but no tags
  const booksToTag = books.filter(book => {
    const hasClassification = book.classification && book.classification.trim();
    const hasTags = book.tags && book.tags.trim();
    return hasClassification && !hasTags;
  });

  console.log(`Books with classification but no tags: ${booksToTag.length}\n`);

  if (booksToTag.length === 0) {
    console.log('No books to process. Exiting.');
    return;
  }

  // Process each book
  let processedCount = 0;
  const preview = [];

  booksToTag.forEach((book) => {
    const tags = classificationToTags(book.classification);
    const simplified = simplifyTags(tags);

    if (simplified.length > 0) {
      book.tags = CSVHandler.sanitizeCSVField(simplified.join(', '));
      processedCount++;

      // Preview first 10
      if (preview.length < 10) {
        preview.push({
          id: book.id,
          title: (book.title || '').substring(0, 50),
          classification: book.classification,
          tags: book.tags
        });
      }
    }
  });

  console.log(`Processed ${processedCount} books\n`);
  console.log('Preview of first 10 tagged books:');
  console.log('=================================\n');

  preview.forEach(p => {
    console.log(`[${p.id}] ${p.title}`);
    console.log(`  Classification: ${p.classification}`);
    console.log(`  → Tags: ${p.tags}\n`);
  });

  // Ask for confirmation
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  let answer = '';
  try {
    answer = await rl.question(`\nUpdate ${processedCount} books in ${displayPath}? (yes/no): `);
  } finally {
    rl.close();
  }

  const normalizedAnswer = answer.trim().toLowerCase();
  if (normalizedAnswer === 'yes' || normalizedAnswer === 'y') {
    // Create backup via CSVHandler (lands in src/_data/backups/writes/, not catalog/)
    const backup = CSVHandler.createBackup(targetCsv);
    console.log(`\nBackup created: ${path.relative(process.cwd(), backup)}`);

    // Neutralize formula prefixes on all string fields before writing
    const safeBooks = books.map(row => {
      const out = {};
      for (const [k, v] of Object.entries(row)) {
        out[k] = typeof v === 'string' ? CSVHandler.sanitizeCSVField(v) : v;
      }
      return out;
    });

    // Write updated CSV atomically using canonical quoting (quoted_empty: false)
    const output = stringify(safeBooks, {
      header: true,
      quoted: true,
      quoted_empty: false
    });
    const tmpPath = `${targetCsv}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmpPath, output);
      fs.renameSync(tmpPath, targetCsv);
    } catch (writeErr) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw writeErr;
    }
    console.log(`Updated ${displayPath} with ${processedCount} new tags`);
    console.log('\n✅ Done!');
  } else {
    console.log('\nAborted. No changes made.');
  }
}

// Run if called directly
if (require.main === module) {
  main().catch(error => {
    console.error('Error:', error);
    process.exit(1);
  });
}

module.exports = { classificationToTags, simplifyTags };
