# Catalogue CSV backups

The entire Hudson Street Library site is generated from the catalogue CSVs:
one `src/_data/catalog/<wing>.csv` per wing, declared in
`src/_data/wings.json`.

## Where backups live

Snapshot CSVs are no longer committed into this folder (storing 240+ copies in
git grew the repository by over 600 MB alongside git's own full history of
`src/_data/catalog/*.csv`). Durable backups are kept in three places instead:

1. **GitHub Actions artifacts (90-day retention):** The
   [`Backup catalogue CSVs`](../.github/workflows/backup-books-csv.yml) workflow
   validates every wing CSV on every catalog push and daily at 03:00 UTC, then
   uploads `catalogue-csv-backup` (all `src/_data/catalog/*.csv` + `wings.json`).
2. **Git history:** Every committed state of every wing CSV is permanently
   recoverable from git without duplicating files in the working tree.
3. **Local scheduled backups:** `scripts/backup-books-csv.sh` writes rotated
   hourly/daily/weekly copies to `src/_data/backups/` and
   `~/.hudson-library-backups/`.

## Restoring from a backup

### From GitHub Actions
Download the latest `catalogue-csv-backup` artifact from **Actions → Backup
catalogue CSVs** and copy the wing CSV over `src/_data/catalog/<wing>.csv`.

### From git history

```bash
git log --oneline --follow -- src/_data/catalog/art.csv   # find a good commit
git show <commit>:src/_data/catalog/art.csv > src/_data/catalog/art.csv
git show <commit>:src/_data/books.csv > src/_data/catalog/art.csv   # commits before 2026-10-05

# Validate every file plus id uniqueness across files, then commit
npm run test:csv
git add src/_data/catalog/art.csv && git commit -m "restore: art wing from backup"
```
