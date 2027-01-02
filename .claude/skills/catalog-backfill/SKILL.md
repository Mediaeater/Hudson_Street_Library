---
name: catalog-backfill
description: Wing-aware parallel workflow for backfilling missing book write-ups, metadata, and cover art across Hudson Street Library catalogue CSVs without CSV merge conflicts.
---

# Catalog Backfill Workflow

Use this workflow when filling batches of missing write-ups (`description`), metadata, or cover art (`image_url`) across `src/_data/catalog/<wing>.csv`.

## Core Architecture: Staged Fan-Out + Single-Writer Apply

Parallel research agents **never** edit `src/_data/catalog/*.csv` or write into `src/assets/images/books/`. Instead:

1. **Triage** the target wing(s) with `scripts/covers/report.js` and `scripts/utils/catalog.js` (`loadCatalogSync`).
   - Separate into clean buckets:
     - **Missing both** (stub rows: write-up + metadata + cover URL)
     - **Missing write-up only** (has cover on disk, blank `description`)
     - **Missing cover only** (has `description`, blank or placeholder `image_url`; prioritize ISBN-bearing rows first, skip rows already marked `"cover to be photographed"` in `notes`)
     - **Hold aside** previously verdicted skips (`plans/stub-fill/SKIPPED.md`) and zero-clue `Unknown`-title rows.
2. **Split** actionable rows into balanced JSON batch files (12–22 rows per agent) in a temporary/scratch directory.
3. **Fan out** parallel agents:
   - **Book Researchers** write one `book_<id>.json` per resolved book plus `skipped_batch_N.json` for genuinely ambiguous/unidentifiable rows (never guess):
     ```json
     {
       "id": 156,
       "overwrite_fields": ["title"],
       "fields": {
         "title": "Bill Brandt: Shadow & Light",
         "publisher": "The Museum of Modern Art",
         "publication_year": "2013",
         "isbn_asin": "9780870708459",
         "description": "<p>Framing sentence...</p><p class=\"mt-6\">Contents and publication context...</p><p class=\"mt-6\">Artist context...</p>",
         "tags": "Photography, Portraiture, Exhibition Catalog",
         "classification": "Photographer Monograph",
         "language": "English"
       },
       "cover_url": "https://...",
       "confidence": "high",
       "sources": ["https://..."]
     }
     ```
   - **Cover Hunters** write one JSON array `results_batch_N.json` of `{ "id", "title", "isbn", "cover_url", "source_page", "note" }`.
4. **Apply write-ups & metadata sequentially** (single writer, zero churn):
   ```bash
   node scripts/apply-book-batch.js <results-dir> --dry-run
   node scripts/apply-book-batch.js <results-dir>
   ```
   - Uses `scripts/set-book-fields.js` (byte-for-byte round-trip check).
   - Preserves all existing non-empty cells unless explicitly listed in `overwrite_fields`.
   - Runs built-in curatorial prose lint (banned marketing/valuation words, `&amp;`, `<p>` breaks).
5. **Download & attach covers sequentially** (single writer):
   ```bash
   node scripts/covers/attach-batch.js <results-dir-or-files...> --summary summary.json
   ```
   - Uses `scripts/covers/attach.js` (magic-byte sniffing, rejects HTML/GIF/1x1 stubs, converts PNG/WebP to JPEG, enforces canonical `{last}_{first}_{title}_{isbn}.jpg` naming, writes leading-slash `image_url`).
   - Automatically tries `[cover_url -> AbeBooks ISBN -> OpenLibrary ISBN]` when an ISBN is present.
   - Never run `apply-book-batch.js` and `attach-batch.js` concurrently against the same CSV.
6. **Validate & ship**:
   ```bash
   npm run test:csv
   node scripts/covers/report.js --wing art --summary
   git add src/_data/catalog/ src/assets/images/books/
   git commit -m "catalogue: wave N backfill (<X> write-ups, <Y> covers)"
   git pull --rebase && git push
   ```

## House Rules Enforced

- **No prices or valuation language** anywhere (`price` column is always skipped; no "collectible", "sought-after", auction prices, or rarity hype).
- **3-beat curatorial descriptions** (`800–1300` chars, `<p>` + two `<p class="mt-6">`, `<em>` for titles, literal `&`, never `&amp;`).
- **Comma-separated tags**, never semicolons, and no form words like `Monograph` in `tags`.
- **Never guess** on ambiguous `Unknown`-title rows or multi-edition self-titled monographs — log them in `skipped_batch_N.json` for collector confirmation.
