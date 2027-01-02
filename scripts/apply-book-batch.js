#!/usr/bin/env node
'use strict';
/**
 * Batch-apply staged book metadata/write-up JSON files to the catalogue CSVs.
 *
 *   node scripts/apply-book-batch.js <dir-or-file...> [--dry-run] [--no-prose-check]
 *
 * Each JSON file (`book_<id>.json`) is an object:
 *   {
 *     "id": 156,
 *     "overwrite_fields": ["title"],   // optional allowlist of populated cells to replace
 *     "fields": {
 *       "description": "<p>…</p><p class=\"mt-6\">…</p>",
 *       "publisher": "…",
 *       "tags": "Art, Photography"
 *     }
 *   }
 *
 * Rules enforced:
 *   - Uses `setBookFields` (surgical single-row edits, byte-for-byte round-trip check).
 *   - Never writes `id`, `price`, or `image_url` (use `scripts/covers/attach-batch.js` for covers).
 *   - Existing non-empty cells are preserved unless explicitly listed in `overwrite_fields`.
 *   - Runs a built-in curatorial prose lint on every `description` (marketing/valuation
 *     language, `&amp;`, paragraph structure) unless `--no-prose-check` is passed.
 */
const fs = require('fs');
const path = require('path');
const { loadCatalogSync } = require('./utils/catalog');
const { setBookFields } = require('./set-book-fields');

const SKIP_COLUMNS = new Set(['id', 'price', 'image_url']);
const BANNED_PROSE = /\b(stunning|breathtaking|boasts|masterpiece|iconic|seminal|delves|showcases|testament|must-have|tour de force|rich tapestry|sought-after|collectible|valuable|auction|price|usd|\$\d)\b/gi;

function collectJsonFiles(inputs) {
    const out = [];
    for (const input of inputs) {
        const resolved = path.resolve(input);
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) {
            const entries = fs.readdirSync(resolved)
                .filter(f => /^book_\d+\.json$/i.test(f))
                .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
            for (const f of entries) out.push(path.join(resolved, f));
        } else if (stat.isFile() && resolved.endsWith('.json')) {
            out.push(resolved);
        }
    }
    return out;
}

function lintDescription(id, desc) {
    const problems = [];
    const hits = desc.match(BANNED_PROSE) || [];
    if (hits.length) problems.push(`banned terms: ${[...new Set(hits)].join(', ')}`);
    if (desc.includes('&amp;')) problems.push('contains &amp; (use literal &)');
    const pCount = (desc.match(/<p\b/g) || []).length;
    if (desc.length > 500 && pCount < 2) problems.push(`long description (${desc.length} chars) missing <p> breaks`);
    if (desc.trim().length < 200) problems.push(`very short description (${desc.trim().length} chars)`);
    return problems.length ? `[${id}] ${problems.join('; ')}` : null;
}

function main(argv) {
    const args = argv.slice(2);
    const flags = new Set(args.filter(a => a.startsWith('--')));
    const inputs = args.filter(a => !a.startsWith('--'));
    const dryRun = flags.has('--dry-run');
    const proseCheck = !flags.has('--no-prose-check');

    if (flags.has('--help') || !inputs.length) {
        console.error('Usage: node scripts/apply-book-batch.js <dir-or-file...> [--dry-run] [--no-prose-check]');
        process.exit(flags.has('--help') ? 0 : 2);
    }

    const files = collectJsonFiles(inputs);
    if (!files.length) {
        console.error('No book_<id>.json files found.');
        process.exit(1);
    }

    const { data } = loadCatalogSync();
    const byId = new Map(data.map(r => [String(r.id), r]));

    let applied = 0;
    let skipped = 0;
    let proseWarnings = 0;
    let errors = 0;

    for (const file of files) {
        let rec;
        try {
            rec = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (err) {
            console.error(`ERR parse ${path.basename(file)}: ${err.message}`);
            errors++;
            continue;
        }
        const id = String(rec.id);
        const existing = byId.get(id);
        if (!existing) {
            console.error(`ERR [${id}] not found in catalogue (${path.basename(file)})`);
            errors++;
            continue;
        }

        const allowOverwrite = new Set(rec.overwrite_fields || []);
        const toSet = {};
        for (const [k, v] of Object.entries(rec.fields || {})) {
            if (SKIP_COLUMNS.has(k)) continue;
            if (v === null || v === undefined || String(v).trim() === '') continue;
            const cur = String(existing[k] || '').trim();
            if (!cur || allowOverwrite.has(k)) {
                toSet[k] = String(v).trim();
            }
        }

        if (!Object.keys(toSet).length) {
            skipped++;
            continue;
        }

        if (proseCheck && toSet.description) {
            const warn = lintDescription(id, toSet.description);
            if (warn) {
                console.warn(`PROSE ${warn}`);
                proseWarnings++;
            }
        }

        try {
            const res = setBookFields(id, toSet, { overwrite: true, dryRun });
            const overwrote = [...allowOverwrite].filter(k => Object.prototype.hasOwnProperty.call(toSet, k));
            const suffix = overwrote.length ? ` (overwrote: ${overwrote.join(', ')})` : '';
            console.log(`  ${dryRun ? 'DRY' : 'OK '} [${id}] ${res.changed.length} field(s)${suffix}`);
            applied++;
        } catch (err) {
            console.error(`ERR [${id}] ${err.message}`);
            errors++;
        }
    }

    console.log(`\n${dryRun ? 'Dry-run' : 'Applied'}: ${applied} updated, ${skipped} unchanged, ${proseWarnings} prose warning(s), ${errors} error(s).`);
    process.exit(errors ? 1 : 0);
}

if (require.main === module) main(process.argv);

module.exports = { collectJsonFiles, lintDescription };
