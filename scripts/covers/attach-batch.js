#!/usr/bin/env node
'use strict';
/**
 * Batch cover downloader and attacher built on `scripts/covers/attach.js`.
 *
 *   node scripts/covers/attach-batch.js <file-or-dir...> [--dry-run] [--overwrite] [--no-isbn-fallback] [--summary out.json]
 *
 * Accepts:
 *   - JSON arrays of `{ id, isbn?, cover_url? }` (e.g. Cover Hunter batch outputs)
 *   - Individual `book_<id>.json` objects `{ id, cover_url?, fields?: { isbn_asin? } }`
 *   - Directories containing either pattern
 *
 * For each unique row id, tries URLs in order:
 *   1. `cover_url` from the JSON
 *   2. `https://pictures.abebooks.com/isbn/<isbn>-us-300.jpg` (when ISBN present)
 *   3. `https://covers.openlibrary.org/b/isbn/<isbn>-L.jpg` (when ISBN present)
 *
 * Every candidate goes through `attachCover`, which validates magic bytes,
 * rejects HTML/GIF/1x1 stubs, converts PNG/WebP to JPEG, names the file by
 * house convention, and updates `image_url` in the row's wing CSV.
 */
const fs = require('fs');
const path = require('path');
const { attachCover } = require('./attach');

function cleanIsbn(raw) {
    const s = String(raw || '').replace(/[^0-9Xx]/g, '');
    return (s.length === 10 || s.length === 13) ? s : '';
}

function collectJsonFiles(inputs) {
    const out = [];
    for (const input of inputs) {
        const resolved = path.resolve(input);
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) {
            const entries = fs.readdirSync(resolved)
                .filter(f => f.endsWith('.json') && !f.startsWith('skipped'))
                .sort();
            for (const f of entries) out.push(path.join(resolved, f));
        } else if (stat.isFile() && resolved.endsWith('.json')) {
            out.push(resolved);
        }
    }
    return out;
}

function collectJobs(files, { isbnFallback = true } = {}) {
    const jobs = new Map();
    const addRecord = (rec, source) => {
        if (!rec || rec.id === undefined || rec.id === null) return;
        const id = String(rec.id);
        const isbn = cleanIsbn(rec.isbn || (rec.fields && rec.fields.isbn_asin));
        const urls = [];
        if (rec.cover_url && /^https?:\/\//i.test(rec.cover_url)) urls.push(rec.cover_url);
        if (isbnFallback && isbn) {
            urls.push(`https://pictures.abebooks.com/isbn/${isbn}-us-300.jpg`);
            urls.push(`https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg`);
        }
        if (!urls.length) return;
        if (jobs.has(id)) {
            const prev = jobs.get(id);
            prev.urls = [...new Set([...prev.urls, ...urls])];
        } else {
            jobs.set(id, { id, source, isbn, urls: [...new Set(urls)] });
        }
    };

    for (const file of files) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const source = path.basename(file);
        if (Array.isArray(parsed)) {
            for (const rec of parsed) addRecord(rec, source);
        } else if (parsed && typeof parsed === 'object') {
            addRecord(parsed, source);
        }
    }
    return [...jobs.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

async function main(argv) {
    const args = argv.slice(2);
    const flags = new Set();
    const inputs = [];
    let summaryPath = null;

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--summary' && args[i + 1]) {
            summaryPath = args[++i];
        } else if (args[i].startsWith('--')) {
            flags.add(args[i]);
        } else {
            inputs.push(args[i]);
        }
    }

    if (flags.has('--help') || !inputs.length) {
        console.error('Usage: node scripts/covers/attach-batch.js <file-or-dir...> [--dry-run] [--overwrite] [--no-isbn-fallback] [--summary out.json]');
        process.exit(flags.has('--help') ? 0 : 2);
    }

    const dryRun = flags.has('--dry-run');
    const overwrite = flags.has('--overwrite');
    const isbnFallback = !flags.has('--no-isbn-fallback');

    const files = collectJsonFiles(inputs);
    const jobs = collectJobs(files, { isbnFallback });
    console.log(`Processing ${jobs.length} cover job(s) from ${files.length} file(s)...`);

    const attached = [];
    const failed = [];

    for (const job of jobs) {
        let ok = false;
        const errors = [];
        for (const url of job.urls) {
            try {
                const res = await attachCover(job.id, url, { overwrite, dryRun });
                attached.push({
                    id: job.id,
                    source: job.source,
                    title: res.title,
                    image_url: res.image_url,
                    width: res.width,
                    height: res.height,
                    bytes: res.bytes,
                    used_url: url,
                });
                console.log(`  ${dryRun ? 'DRY' : 'OK '} [${job.id}] ${res.width}x${res.height} ${(res.bytes / 1024).toFixed(1)}KB -> ${res.image_url}`);
                ok = true;
                break;
            } catch (err) {
                errors.push(`${url} => ${err.message}`);
            }
        }
        if (!ok) {
            failed.push({ id: job.id, source: job.source, isbn: job.isbn, errors });
            console.log(`  FAIL [${job.id}] (${errors.length} url(s) tried): ${errors[0]}`);
        }
    }

    const summary = {
        total: jobs.length,
        attached_count: attached.length,
        failed_count: failed.length,
        attached,
        failed,
    };
    if (summaryPath) {
        fs.writeFileSync(path.resolve(summaryPath), JSON.stringify(summary, null, 2));
    }
    console.log(`\nDone: ${attached.length}/${jobs.length} attached, ${failed.length} failed.`);
}

if (require.main === module) {
    main(process.argv).catch(err => {
        console.error(err);
        process.exit(1);
    });
}

module.exports = { collectJobs, cleanIsbn };
