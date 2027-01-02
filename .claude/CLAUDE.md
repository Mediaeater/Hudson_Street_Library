# Hudson Street Library - Project Instructions

## Critical Rules (Learned from 100+ Fix Commits)

### CSV Data Management

**ALWAYS use CSVHandler for programmatic CSV editing:**
- Use `CSVHandler` class from `scripts/utils/csv-handler.js` for any Node.js script that modifies a catalogue CSV
- Never use raw csv-parse/csv-stringify - CSVHandler handles quote escaping, multi-line fields, validation, and automatic backups
- Example: `const handler = new CSVHandler(); const books = await handler.readCSV();`

**Run CSV validation before committing:**
- Always run `npm run test:csv` before committing changes to any catalogue CSV (it checks every file plus id uniqueness across files)
- Pre-commit hook enforces this, but verify manually if bypassed
- A single structural error breaks the entire Eleventy build

**The catalogue is several files, one schema:**
- One `src/_data/catalog/<wing>.csv` per wing (`art.csv` is the art wing and the
  default; it was `src/_data/books.csv` until Oct 2026), declared in
  `src/_data/wings.json` (registry; schema in `src/schemas/wings.schema.json`).
  Each wing owns an integer id block.
- Loaded and merged by `scripts/utils/catalog.js` (`loadCatalog` /
  `loadCatalogSync`), which stamps `collection` from the file and throws on a
  duplicate id, an out-of-block id, or a bad column count. Never read a
  wing file directly from `_data` modules or `.eleventy.js`.

**Every catalogue CSV must have exactly 37 columns per row:**
(`id` … `cataloged_date`; every column is in use.)
- Every file under `src/_data/catalog/` shares the `art.csv` header exactly
- Run `node scripts/validate-csv-structure.js` if you manually edit a CSV
- Missing or extra columns cause build failures

### Book Metadata Rules

**Tags MUST be comma-separated:**
- Use format: `"Art, Photography, Zines"` NOT `"Art; Photography; Zines"`
- Template splits on comma: `book.tags.split(',')`
- Semicolons cause all tags to render as a single element instead of individual clickable tags
- Critical for UI function and related books scoring

**image_url must have leading slash:**
- Correct: `/assets/images/books/filename.jpg`
- Wrong: `assets/images/books/filename.jpg`
- Missing slash breaks relative path resolution, causing 404s on book pages

**Description authoring (the book page's main text):**
- The page `description` is ingested from research-asst's `description.extended` (falls back to the short `main`). research-asst authors `extended`; add-book verifies it landed.
- Author it in three beats: **(1) a top-line framing/review sentence** — what the work is and why it matters; it also becomes the Recently-Added snippet (~280-char truncation), so it must stand alone — then **(2) a summary** of the book (contents, approach, publication/exhibition context), then **(3) artist + other-works context** when the artist has a body of work.
- Format with paragraph breaks: descriptions > 500 characters use `<p>` tags with `class="mt-6"` spacing, the framing sentence as the first `<p>`. Never create single-blob descriptions.
- Target ~800–1300 characters for a major book; curatorial voice, matching existing entries.
- After adding, verify this landed. If only the thin `main` summary did (no framing, no artist context), re-run `/research-asst` for that title rather than hand-writing prose.

**Never include prices:**
- The `price` field in CSV should always be empty
- When gathering book metadata, skip price information entirely
- If price data is accidentally added, remove it immediately

**Preserve ALL user-provided metadata:**
- When adding books, preserve all metadata the user provides
- Don't discard information during data entry
- If unsure about a field, include it - don't leave it blank

### Prose We Publish — run de-slop

**Anything written for a reader gets scanned before it ships.** Book descriptions, news
posts and articles, collection blurbs, reviews, and written summaries or reports handed
over as a deliverable. Not chat replies, not commit messages, not `plans/` notes.

```bash
node scripts/deslop-descriptions.js <id>              # a catalogue description
node scripts/deslop-descriptions.js --all             # the whole catalogue
python3 ~/.claude/skills/de-slop/scripts/scan.py src/news/<page>.html   # news, or any file
```

Exit 0 clean, 1 tics found. Fix by writing the plain sentence the tic was dressing up, then
re-run — not by rewording around the regex. A line that is right as written can be marked
`<!-- de-slop: ignore -->` on the line before it.

The two that bite this project hardest: **publisher blurbs**, which arrive pre-loaded with
"boasts" / "breathtaking" / dash-appositive tails and carry them straight into a
description; and the **run checks**, which compare consecutive sentences — so scan each
description as its own document (`deslop-descriptions.js` does), never as one concatenated
stream, or a shelf of similarly-worded magazine rows reports phantom hits.

### Adding Books

- Use the `add-book` skill (it delegates research to `research-asst`); interactive manual entry is `npm run add`.
- For bulk/parallel backfills of missing write-ups or cover art, use the `catalog-backfill` skill (`.claude/skills/catalog-backfill/SKILL.md`) with `scripts/apply-book-batch.js` and `scripts/covers/attach-batch.js` (staged fan-out + single-writer apply).
- Never automate the interactive script via stdin; write Node scripts using CSVHandler instead.
- Cover naming, `image_url` leading-slash rule, and the post-add checklist live in the `add-book` skill.

### Deployment

- Auto-deploys via GitHub Actions on push to `main`, published from the `gh-pages` branch.
- Status checks and troubleshooting (Pages source must be gh-pages, zero-run pushes, audit gate): `deploy-status` skill.

### Git Workflow

**Push directly to main after committing:**
- No need to ask permission after creating a commit
- Just push to main branch immediately
- This is the established workflow for this project

**Always push with `git pull --rebase && git push`:**
- The backup workflow commits a `csv-backups/` snapshot to main after every push that touches a catalogue CSV, so a plain `git push` during back-to-back adds gets rejected (remote ahead)
- The rebase is always clean: bot commits only touch `csv-backups/`, book adds touch `catalog/*.csv` + images
- This is expected behavior, not an error — don't troubleshoot it

### Backup System (CRITICAL)

- The files under `src/_data/catalog/` (`art.csv` plus one per wing) are the only source of truth. They are protected by the GitHub remote, `csv-backups/` (committed by the Actions bot), and launchd copies every 6 hours to `~/.hudson-library-backups/` and `src/_data/backups/` (copies prefixed `catalog_<wing>_`; copies named `books_…` are the art wing from before the Oct 2026 rename).
- The scheduled run uses `--no-git` deliberately: the script's git path commits with `--no-verify`, skipping the CSV structure check. Don't change it.
- Verify the job, run a manual backup, or restore: `csv-backup` skill. After any restore, run `npm run test:csv` before committing.

## Design Language

The page design rules (square corners, no fills, two typefaces, slate accent, cool paper,
section structure, palette tokens, the computed-style check) live in
`.claude/rules/design-language.md`, which loads when you touch `src/**/*.html|njk|css`.
Read it and `src/index.html` before writing or restyling any page.

## Key Metadata Fields

**collection_grouping** - Groups thematically related books (e.g., "Ephemera", "Photography", "Magazines")

**classification** - High-level categorization (used in related books logic)

**accession_no / cataloged_date** - `YYYY-MM-DD`. A new acquisition gets `accession_no` = today; a
shelf book entered now gets `cataloged_date` = today and a blank `accession_no` (add-book skill,
*Intake Dating*). Older rows carry `Month YYYY`, which still parses; a season string hides the row
from both Recently pages.

**publisher_url** - Should point to book page, not publisher home page
- Direct book links provide more value for readers

## Documentation

- **CSV Workflow:** `docs/CSV_WORKFLOW_GUIDE.md` - Complete workflow and rules
