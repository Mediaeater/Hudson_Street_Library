#!/usr/bin/env node
/**
 * Pre-ingest validator for research-asst `book_data_{slug}.json` records.
 *
 * Automates Step 3 of the `add-book` skill before `add-book-from-text.js --json`
 * touches any catalogue CSV, catching schema, prose, cover, and policy faults
 * while the record is still cheap to fix.
 *
 * Usage:
 *   node scripts/validate-book-json.js <path-to-json> [<path-to-json> ...]
 *   node scripts/validate-book-json.js --json-output <path-to-json>
 *
 * Exit codes:
 *   0  No errors (warnings may still be printed)
 *   1  One or more blocking errors found
 *   2  Usage / file read error
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');

const EDITION_RE = /\b(expanded|revised|second|third|fourth|special|deluxe|limited|collector'?s|anniversary|updated)\s+edition\b/i;
const PRICE_RE = /(?:^|[\s(])(?:\$|€|£|USD|EUR|GBP)\s?\d+(?:[.,]\d{2})?\b/i;

function isNonEmptyString(v) {
    return typeof v === 'string' && v.trim().length > 0;
}

function sniffImage(buf) {
    if (!buf || buf.length < 12) return 'unknown';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
    if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
    return 'unknown';
}

function stripTags(html) {
    return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Validate a parsed book_data JSON object.
 * @param {Object} data
 * @param {{ srcDir?: string }} [options]
 * @returns {{ valid: boolean, errors: string[], warnings: string[] }}
 */
function validateBookJson(data, options = {}) {
    const srcDir = options.srcDir || SRC_DIR;
    const errors = [];
    const warnings = [];

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { valid: false, errors: ['Root JSON value must be an object'], warnings };
    }

    // 1. id must be absent (assigned at ingest)
    if (data.id !== undefined && data.id !== null && data.id !== '') {
        errors.push(`"id" must be absent before ingest (found ${JSON.stringify(data.id)}); ids are assigned by add-book-from-text.js`);
    }

    // 2. price must never be set
    if (data.price !== undefined && data.price !== null && String(data.price).trim() !== '') {
        errors.push('"price" must never be stored in book_data JSON (policy prohibits price data)');
    }

    // 3. research_log shape (prevents ingest crash on .join)
    if (!data.research_log || typeof data.research_log !== 'object' || !Array.isArray(data.research_log.sources_checked)) {
        errors.push('"research_log" must be an object with a "sources_checked" array (otherwise ingest crashes on .join)');
    } else if (data.research_log.sources_checked.length === 0) {
        warnings.push('"research_log.sources_checked" is empty');
    }

    // 4. title / subtitle rules
    if (!isNonEmptyString(data.title)) {
        errors.push('"title" is required and must be a non-empty string');
    }
    if (isNonEmptyString(data.subtitle)) {
        const titleLower = String(data.title || '').toLowerCase();
        const subLower = data.subtitle.trim().toLowerCase();
        if (titleLower.includes(subLower)) {
            warnings.push('"subtitle" is already contained in "title"; leave subtitle null to avoid duplicate title text on ingest');
        }
        if (EDITION_RE.test(data.subtitle)) {
            errors.push(`"subtitle" contains edition text (${JSON.stringify(data.subtitle)}); put edition info in "edition" so it does not glue onto the display title`);
        }
    }

    // 5. authors[0].name, .last, .first
    if (!Array.isArray(data.authors) || data.authors.length === 0) {
        errors.push('"authors" must be a non-empty array');
    } else {
        data.authors.forEach((a, i) => {
            if (!a || typeof a !== 'object' || !isNonEmptyString(a.name)) {
                errors.push(`"authors[${i}].name" is required (becomes author_full_name)`);
            }
        });
        const primary = data.authors[0];
        if (primary && !isNonEmptyString(primary.last)) {
            errors.push('"authors[0].last" must be set explicitly (fallback name split mangles East Asian and particle surnames)');
        }
    }

    // 6. publisher & publisher_url
    const pubUrl = typeof data.publisher === 'object' && data.publisher !== null
        ? (data.publisher.url || data.publisher_url)
        : data.publisher_url;
    if (typeof data.publisher === 'object' && data.publisher !== null) {
        if (!isNonEmptyString(data.publisher.name)) {
            warnings.push('"publisher.name" is missing');
        }
    } else if (!isNonEmptyString(data.publisher)) {
        warnings.push('"publisher" is missing');
    }
    if (isNonEmptyString(pubUrl)) {
        try {
            const parsed = new URL(pubUrl);
            if (!/^https?:$/.test(parsed.protocol)) {
                errors.push(`"publisher.url" must be http(s): ${pubUrl}`);
            } else if (parsed.pathname === '/' || parsed.pathname === '') {
                warnings.push(`"publisher.url" (${pubUrl}) appears to be a homepage rather than the book's own page`);
            } else if (/\.(jpe?g|png|webp|gif)$/i.test(parsed.pathname)) {
                errors.push(`"publisher.url" (${pubUrl}) points to an image file instead of a book page`);
            }
        } catch (_) {
            errors.push(`"publisher.url" is not a valid URL: ${pubUrl}`);
        }
    }

    // 7. tags must be an array of strings (prevents ingest crash on .join)
    if (!Array.isArray(data.tags)) {
        errors.push('"tags" must be an array of strings (a bare string crashes ingest on .join)');
    } else {
        if (data.tags.length === 0) {
            warnings.push('"tags" array is empty');
        }
        const badTags = data.tags.filter(t => typeof t !== 'string' || !t.trim() || t.includes(';'));
        if (badTags.length > 0) {
            errors.push(`"tags" contains invalid or semicolon-delimited entries: ${JSON.stringify(badTags)}`);
        }
    }

    // 8. cover_image validation
    if (data.cover_image && typeof data.cover_image === 'object') {
        const lp = data.cover_image.local_path;
        if (isNonEmptyString(lp)) {
            if (!lp.startsWith('/assets/images/books/')) {
                errors.push(`"cover_image.local_path" must start with "/assets/images/books/" (got ${JSON.stringify(lp)})`);
            } else {
                const booksDir = path.resolve(srcDir, 'assets', 'images', 'books');
                const diskPath = path.resolve(srcDir, lp.replace(/^\/+/, ''));
                if (!diskPath.startsWith(booksDir + path.sep)) {
                    errors.push(`"cover_image.local_path" escapes /assets/images/books/: ${JSON.stringify(lp)}`);
                } else if (!fs.existsSync(diskPath)) {
                    errors.push(`"cover_image.local_path" file does not exist on disk: ${path.relative(ROOT, diskPath)}`);
                } else {
                    const buf = fs.readFileSync(diskPath);
                    const kind = sniffImage(buf);
                    if (buf.length < 2048) {
                        errors.push(`Cover file is only ${buf.length} bytes (likely a failed download or placeholder stub)`);
                    } else if (kind !== 'jpeg') {
                        warnings.push(`Cover file is ${kind.toUpperCase()}, not JPEG (convert with sips/sharp rather than renaming)`);
                    }
                }
            }
        } else if (!isNonEmptyString(data.cover_image.url)) {
            warnings.push('"cover_image" has neither "local_path" nor "url"');
        }
    } else {
        warnings.push('No "cover_image" object present');
    }

    // 9. description.extended structure & curatorial beats
    const desc = data.description && typeof data.description === 'object' ? data.description : {};
    const extended = isNonEmptyString(desc.extended) ? desc.extended.trim() : '';
    const main = isNonEmptyString(desc.main) ? desc.main.trim() : '';
    if (!extended) {
        if (main) {
            warnings.push('"description.extended" is missing; thin "description.main" would ship instead');
        } else {
            errors.push('"description.extended" (or fallback "description.main") is required');
        }
    } else {
        const plain = stripTags(extended);
        if (plain.length < 400) {
            warnings.push(`"description.extended" is short (${plain.length} chars; target ~800-1300 chars across 3 beats)`);
        }
        if (plain.length > 500 && !/<p[\s>]/i.test(extended)) {
            errors.push('"description.extended" is >500 chars without <p> paragraph breaks (never ship single-blob descriptions)');
        }
        const pMatches = extended.match(/<p\b[^>]*>/gi) || [];
        if (pMatches.length >= 2 && !pMatches.slice(1).every(tag => /class=["'][^"']*mt-6/.test(tag))) {
            warnings.push('Subsequent <p> paragraphs in "description.extended" should carry class="mt-6"');
        }
        if (PRICE_RE.test(plain)) {
            warnings.push('"description.extended" appears to contain price text (policy prohibits prices in descriptions)');
        }
    }

    if (isNonEmptyString(data.notes) && PRICE_RE.test(data.notes)) {
        warnings.push('"notes" appears to contain price text (policy prohibits prices in notes)');
    }

    // 10. Dimensions numeric fields
    for (const dim of ['height_cm', 'width_cm', 'depth_cm', 'weight_g']) {
        if (data[dim] !== undefined && data[dim] !== null && data[dim] !== '') {
            const n = Number(data[dim]);
            if (!Number.isFinite(n) || n <= 0) {
                errors.push(`"${dim}" must be a positive number when present (got ${JSON.stringify(data[dim])})`);
            }
        }
    }
    if (isNonEmptyString(data.dimensions) && data.height_cm == null && data.width_cm == null) {
        warnings.push('"dimensions" string is set but "height_cm"/"width_cm" are absent (ingest never parses the dimensions string)');
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
    };
}

function main(argv) {
    const args = argv.slice(2);
    const jsonOutput = args.includes('--json-output');
    const files = args.filter(a => !a.startsWith('--'));

    if (files.length === 0 || args.includes('--help') || args.includes('-h')) {
        console.error('Usage: node scripts/validate-book-json.js [--json-output] <book_data.json> [...]');
        return 2;
    }

    let anyFailed = false;
    const reports = [];

    for (const file of files) {
        const resolved = path.resolve(file);
        if (!fs.existsSync(resolved)) {
            console.error(`File not found: ${file}`);
            return 2;
        }
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
        } catch (err) {
            console.error(`Invalid JSON in ${file}: ${err.message}`);
            return 2;
        }
        const res = validateBookJson(parsed);
        reports.push({ file, ...res });
        if (!res.valid) anyFailed = true;
    }

    if (jsonOutput) {
        console.log(JSON.stringify(reports, null, 2));
    } else {
        for (const r of reports) {
            const icon = r.valid ? (r.warnings.length ? '⚠️ ' : '✅') : '❌';
            console.log(`${icon} ${r.file} (${r.errors.length} error(s), ${r.warnings.length} warning(s))`);
            for (const e of r.errors) console.log(`   ERROR: ${e}`);
            for (const w of r.warnings) console.log(`   WARN:  ${w}`);
        }
    }

    return anyFailed ? 1 : 0;
}

if (require.main === module) {
    process.exit(main(process.argv));
}

module.exports = { validateBookJson, sniffImage };
