const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse');
const { stringify } = require('csv-stringify');
const { parse: parseSync } = require('csv-parse/sync');
const { stringify: stringifySync } = require('csv-stringify/sync');

/**
 * Unified CSV handler for the Hudson Street Library
 * Consolidates all CSV operations in one place with validation and error recovery
 */

// Expected schema for every catalogue CSV
const BOOKS_SCHEMA = {
    required: ['id', 'title', 'author_full_name'],
    optional: ['author_last', 'author_first', 'publisher', 'publication_year', 'isbn_asin', 'image_url', 'description'],
    defaults: {
        'author_last': '',
        'author_first': '',
        'publisher': '',
        'publication_year': '',
        'isbn_asin': '',
        'image_url': '',
        'description': ''
    }
};

class CSVHandler {
    /**
     * Acquire a lightweight exclusive lockfile (`${filePath}.lock`) around
     * read-modify-write and write operations. Retries briefly if another writer
     * holds the lock and breaks stale locks older than 30 seconds. Always
     * removes the lockfile in `finally`.
     * @param {string} filePath
     * @param {Function} fn
     * @returns {Promise<*>}
     */
    static async withFileLock(filePath, fn) {
        const lockPath = `${filePath}.lock`;
        const STALE_MS = 30000;
        const TIMEOUT_MS = 30000;
        const RETRY_MS = 25;
        const deadline = Date.now() + TIMEOUT_MS;

        let acquired = false;
        while (!acquired) {
            try {
                const fd = fs.openSync(lockPath, 'wx');
                try {
                    fs.writeSync(fd, `${process.pid}\n`);
                } finally {
                    fs.closeSync(fd);
                }
                acquired = true;
            } catch (err) {
                if (err.code !== 'EEXIST') {
                    throw err;
                }
                try {
                    const stat = fs.statSync(lockPath);
                    if (Date.now() - stat.mtimeMs > STALE_MS) {
                        try { fs.unlinkSync(lockPath); } catch { /* raced with another cleaner */ }
                        continue;
                    }
                } catch {
                    // Lock vanished between openSync and statSync; retry immediately
                    continue;
                }
                if (Date.now() >= deadline) {
                    throw new Error(`Timed out waiting for file lock: ${lockPath}`);
                }
                await new Promise(resolve => setTimeout(resolve, RETRY_MS));
            }
        }

        try {
            return await fn();
        } finally {
            try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
        }
    }

    /**
     * Check whether a read() / readBooks() result encountered fatal, parse,
     * recovery, skipped, or invalid-row errors that make overwriting unsafe.
     * @param {Object} readResult
     * @returns {boolean}
     */
    static hasReadErrors(readResult) {
        if (!readResult) return true;
        if (readResult.stats && readResult.stats.invalidRows > 0) return true;
        if (
            Array.isArray(readResult.errors) &&
            readResult.errors.some(e => ['fatal', 'error', 'recovery', 'skipped'].includes(e.type))
        ) {
            return true;
        }
        return false;
    }

    /**
     * Read and parse CSV file with error recovery
     * @param {string} filePath - Path to CSV file
     * @param {Object} options - CSV parse options (strict: false by default)
     * @returns {Promise<{data: Array, errors: Array, stats: Object}>} Parsed data with error information
     */
    static async read(filePath, options = {}) {
        const { strict = false, ...parseOptions } = options;
        const defaultOptions = {
            columns: true,
            skip_empty_lines: true,
            trim: true,
            relax_column_count: true,
            quote: '"',
            escape: '"',
            ...parseOptions
        };

        const result = {
            data: [],
            errors: [],
            stats: {
                totalRows: 0,
                validRows: 0,
                invalidRows: 0,
                correctedRows: 0
            }
        };

        return new Promise((resolve, reject) => {
            let rowIndex = 0;

            const readStream = fs.createReadStream(filePath);
            readStream.on('error', reject);

            readStream
                .pipe(parse(defaultOptions))
                .on('data', (record) => {
                    rowIndex++;
                    result.stats.totalRows++;

                    try {
                        // Validate and clean the record
                        const cleanRecord = this.validateAndCleanRecord(record, rowIndex);
                        result.data.push(cleanRecord.record);

                        if (cleanRecord.corrected) {
                            result.stats.correctedRows++;
                        }
                        result.stats.validRows++;

                        if (cleanRecord.warnings.length > 0) {
                            result.errors.push({
                                row: rowIndex,
                                type: 'warning',
                                warnings: cleanRecord.warnings
                            });
                        }
                    } catch (error) {
                        result.stats.invalidRows++;
                        result.errors.push({
                            row: rowIndex,
                            type: 'error',
                            message: error.message,
                            record: record
                        });
                    }
                })
                .on('end', () => {
                    resolve(result);
                })
                .on('error', (error) => {
                    if (strict) {
                        reject(error);
                        return;
                    }
                    // Try to recover from corrupted CSV
                    this.recoverFromCorruption(filePath, parseOptions)
                        .then(recoveredResult => {
                            recoveredResult.errors.unshift({
                                type: 'recovery',
                                message: `Original parsing failed: ${error.message}. Attempted recovery.`
                            });
                            resolve(recoveredResult);
                        })
                        .catch(() => reject(error));
                });
        });
    }

    /**
     * Write data to CSV file with backup, validation, and file locking
     * @param {string} filePath - Output file path
     * @param {Array} data - Data to write
     * @param {Object} options - CSV stringify options
     * @returns {Promise<{success: boolean, backup?: string, errors: Array}>}
     */
    static async write(filePath, data, options = {}) {
        const { _lockHeld = false, ...restOptions } = options;
        const doWrite = () => this._writeUnlocked(filePath, data, restOptions);

        if (_lockHeld) {
            return doWrite();
        }

        // Validate early before creating directories or lockfiles
        const validation = this.validateDataForWrite(data);
        if (!validation.valid) {
            return { success: false, errors: validation.errors };
        }

        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        try {
            return await this.withFileLock(filePath, doWrite);
        } catch (error) {
            return { success: false, errors: [`Lock error: ${error.message}`] };
        }
    }

    /**
     * Internal write implementation (caller must hold file lock).
     */
    static async _writeUnlocked(filePath, data, options = {}) {
        const { allowedDir, ...stringifyOpts } = options;
        const defaultOptions = {
            header: true,
            quoted: true,
            quoted_empty: false,   // bare empties match the on-disk format (see append below); true churned every row
            escape: '"',
            ...stringifyOpts
        };

        const result = {
            success: false,
            errors: []
        };

        try {
            // Validate data before writing
            const validation = this.validateDataForWrite(data);
            if (!validation.valid) {
                result.errors = validation.errors;
                return result;
            }

            // Create backup if file exists
            if (fs.existsSync(filePath)) {
                const backupOpts = allowedDir ? { allowedDir } : {};
                const backupPath = this.createBackup(filePath, backupOpts);
                result.backup = backupPath;
            }

            // Ensure directory exists
            const dir = path.dirname(filePath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }

            // SECURITY: Enforce CWE-1236 formula neutralization on write paths as well.
            const safeData = data.map(row => {
                const out = {};
                for (const [k, v] of Object.entries(row)) {
                    out[k] = typeof v === 'string' ? this.sanitizeCSVField(v) : v;
                }
                return out;
            });

            return new Promise((resolve) => {
                stringify(safeData, defaultOptions, (err, output) => {
                    if (err) {
                        result.errors.push(`Stringify error: ${err.message}`);
                        resolve(result);
                    } else {
                        const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
                        try {
                            fs.writeFileSync(tmpPath, output);
                            fs.renameSync(tmpPath, filePath);
                            result.success = true;
                        } catch (writeErr) {
                            try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
                            result.errors.push(`Write error: ${writeErr.message}`);
                        }
                        resolve(result);
                    }
                });
            });
        } catch (error) {
            result.errors.push(`Preparation error: ${error.message}`);
            return result;
        }
    }

    /**
     * Append a single record to an existing CSV without rewriting the file.
     *
     * Unlike write(), this never reads back and re-serializes the existing rows,
     * so it can't churn them: the diff is exactly one added line. It also can't
     * mutate other rows via read-time trimming/auto-correction, and it preserves
     * the on-disk format — every non-empty field quoted, empty fields left bare
     * (no ""). Column order and count come from the file's own header row, which
     * also drops any stray keys on `record` (guarding against column drift).
     *
     * @param {string} filePath - Path to the CSV file
     * @param {Object} record - Record keyed by column name; missing => empty
     * @param {Object} options - { allowedDir } to constrain backup location
     * @returns {Promise<{success: boolean, errors: string[], backup?: string, columns?: number}>}
     */
    static async appendBook(filePath, record, options = {}) {
        const result = { success: false, errors: [] };

        try {
            if (!fs.existsSync(filePath)) {
                result.errors.push(`File not found: ${filePath}`);
                return result;
            }

            return await this.withFileLock(filePath, () => {
                if (!fs.existsSync(filePath)) {
                    result.errors.push(`File not found: ${filePath}`);
                    return result;
                }

                const content = fs.readFileSync(filePath, 'utf8');
                if (!content.trim()) {
                    result.errors.push('CSV is empty; cannot determine columns');
                    return result;
                }

                // Canonical column order is the file's header line. Aligning to it
                // keeps the appended row structurally identical to existing rows.
                const nl = content.indexOf('\n');
                const headerLine = (nl === -1 ? content : content.slice(0, nl)).replace(/\r$/, '');
                const headers = parseSync(headerLine, { columns: false, relax_column_count: true, bom: true })[0];
                if (!headers || headers.length === 0) {
                    result.errors.push('Could not parse CSV header row');
                    return result;
                }

                const row = headers.map((h) => {
                    const v = record[h];
                    if (v === undefined || v === null) return '';
                    return this.sanitizeCSVField(String(v));
                });

                // Back up before mutating, matching write()'s safety policy.
                const backupOpts = options.allowedDir ? { allowedDir: options.allowedDir } : {};
                result.backup = this.createBackup(filePath, backupOpts);

                // Serialize only the new row. quoted + quoted_empty:false reproduces
                // the existing format (quoted non-empty, bare empties) so no other
                // row is touched.
                const line = stringifySync([row], {
                    header: false,
                    quoted: true,
                    quoted_empty: false,
                    escape: '"'
                });

                const prefix = content.endsWith('\n') ? '' : '\n';
                fs.appendFileSync(filePath, prefix + line);

                result.success = true;
                result.columns = headers.length;
                return result;
            });
        } catch (error) {
            result.errors.push(`Append error: ${error.message}`);
            return result;
        }
    }

    /**
     * Stream process large CSV files sequentially with proper backpressure
     * @param {string} filePath - Path to CSV file
     * @param {Function} processRow - Function to process each row (can be async)
     * @param {Object} options - CSV parse options
     */
    static async stream(filePath, processRow, options = {}) {
        const defaultOptions = {
            columns: true,
            skip_empty_lines: true,
            trim: true,
            ...options
        };

        const readStream = fs.createReadStream(filePath);
        const parser = parse(defaultOptions);
        readStream.on('error', (err) => parser.destroy(err));
        const piped = readStream.pipe(parser);

        let rowCount = 0;
        try {
            for await (const record of piped) {
                rowCount++;
                await processRow(record, rowCount);
            }
        } catch (error) {
            readStream.destroy();
            parser.destroy();
            throw error;
        }
        return rowCount;
    }

    /**
     * Get CSV stats without loading entire file
     * @param {string} filePath - Path to CSV file
     */
    static async getStats(filePath) {
        let rowCount = 0;
        let columns = [];

        await this.stream(filePath, (record, index) => {
            if (index === 1) {
                columns = Object.keys(record);
            }
            rowCount++;
        });

        return {
            rowCount,
            columns,
            fileSize: fs.statSync(filePath).size
        };
    }

    /**
     * Filter CSV based on criteria
     * @param {string} inputPath - Input CSV path
     * @param {string} outputPath - Output CSV path
     * @param {Function} filterFn - Filter function
     */
    static async filter(inputPath, outputPath, filterFn, options = {}) {
        const readResult = await this.read(inputPath);
        if (this.hasReadErrors(readResult)) {
            throw new Error(`Filter aborted: source CSV has read/parse errors (${readResult.stats.invalidRows} invalid rows)`);
        }
        const filtered = readResult.data.filter(filterFn);
        const writeResult = await this.write(outputPath, filtered, options);
        if (!writeResult.success) {
            throw new Error(`Filter write failed: ${writeResult.errors.join('; ')}`);
        }
        return filtered.length;
    }

    /**
     * Merge multiple CSV files
     * @param {Array<string>} filePaths - Array of CSV file paths
     * @param {string} outputPath - Output file path
     * @param {boolean} removeDuplicates - Remove duplicate rows
     */
    static async merge(filePaths, outputPath, removeDuplicates = false) {
        const allData = [];
        const seen = new Set();
        const errors = [];

        for (const filePath of filePaths) {
            try {
                const result = await this.read(filePath);
                errors.push(...result.errors);

                for (const row of result.data) {
                    const key = JSON.stringify(row);
                    if (!removeDuplicates || !seen.has(key)) {
                        seen.add(key);
                        allData.push(row);
                    }
                }
            } catch (error) {
                errors.push({
                    file: filePath,
                    type: 'file_error',
                    message: error.message
                });
            }
        }

        const writeResult = await this.write(outputPath, allData);
        return {
            totalRows: allData.length,
            errors: [...errors, ...writeResult.errors],
            success: writeResult.success,
            backup: writeResult.backup
        };
    }

    /**
     * Sanitize CSV field to prevent formula injection
     * Spreadsheet applications (Excel, Google Sheets, LibreOffice) interpret
     * cells starting with =, +, -, @, \t, \r, \n as formulas. An attacker
     * can craft CSV data that executes arbitrary commands when opened.
     * (CWE-1236, OWASP injection)
     *
     * @param {string} value - Field value
     * @returns {string} Sanitized value
     */
    static sanitizeCSVField(value) {
        if (typeof value !== 'string') return value;

        // Characters that trigger formula interpretation in spreadsheet apps
        const formulaPrefixes = ['=', '+', '-', '@', '\t', '\r', '\n'];

        if (formulaPrefixes.some(char => value.startsWith(char))) {
            // Prefix with single quote to force text interpretation. This alone
            // neutralizes DDE/formula payloads like =cmd|'/C calc'!A0 — pipes
            // and semicolons are only dangerous inside a formula-prefixed cell,
            // so ordinary prose keeps its punctuation.
            return "'" + value;
        }

        return value;
    }

    /**
     * Validate and clean a single record
     * @param {Object} record - CSV record
     * @param {number} rowIndex - Row number for error reporting
     * @returns {Object} - {record, corrected, warnings}
     */
    static validateAndCleanRecord(record, rowIndex) {
        const result = {
            record: { ...record },
            corrected: false,
            warnings: []
        };

        // Clean string fields - remove extra whitespace, handle null values
        Object.keys(result.record).forEach(key => {
            if (typeof result.record[key] === 'string') {
                const original = result.record[key];
                let cleaned = original.trim();

                // Handle various null representations
                if (cleaned === 'NULL' || cleaned === 'null' || cleaned === 'undefined' || cleaned === '') {
                    cleaned = '';
                }

                // Fix common UTF-8-as-Windows-1252 mojibake sequences (match full
                // 3-char sequences so em-dash/en-dash/ellipsis aren't corrupted).
                cleaned = cleaned.replace(/\u00e2\u20ac\u2122/g, "'");
                cleaned = cleaned.replace(/\u00e2\u20ac\u0153/g, '"');
                cleaned = cleaned.replace(/\u00e2\u20ac\u009d/g, '"');
                cleaned = cleaned.replace(/\u00e2\u20ac\u201c/g, '\u2013');
                cleaned = cleaned.replace(/\u00e2\u20ac\u2014/g, '\u2014');
                cleaned = cleaned.replace(/\u00e2\u20ac\u00a6/g, '\u2026');

                // SECURITY: Prevent CSV formula injection (CWE-1236)
                cleaned = this.sanitizeCSVField(cleaned);

                if (original !== cleaned) {
                    result.corrected = true;
                }

                result.record[key] = cleaned;
            }
        });

        // Books.csv specific validations
        if (this.isBooksCsvRecord(result.record)) {
            // Ensure required fields exist
            BOOKS_SCHEMA.required.forEach(field => {
                if (!result.record[field] || result.record[field].trim() === '') {
                    if (field === 'id') {
                        throw new Error(`Missing required field: ${field}`);
                    } else {
                        result.warnings.push(`Missing required field: ${field}`);
                        if (field === 'author_full_name' && (result.record.author_first || result.record.author_last)) {
                            result.record[field] = `${result.record.author_first || ''} ${result.record.author_last || ''}`.trim();
                        } else {
                            result.record[field] = BOOKS_SCHEMA.defaults[field] || 'Unknown';
                        }
                        result.corrected = true;
                    }
                }
            });

            // Add missing optional fields with defaults
            BOOKS_SCHEMA.optional.forEach(field => {
                if (!(field in result.record)) {
                    result.record[field] = BOOKS_SCHEMA.defaults[field] || '';
                    result.corrected = true;
                }
            });

            // Validate ISBN format
            if (result.record.isbn_asin && result.record.isbn_asin.trim()) {
                const isbn = result.record.isbn_asin.trim();
                if (!isbn.match(/^\d{10,13}$/) && !isbn.match(/^[A-Z0-9]{10}$/)) {
                    result.warnings.push(`Invalid ISBN/ASIN format: ${isbn}`);
                }
            }

            // Validate year
            if (result.record.publication_year && result.record.publication_year.trim()) {
                const year = parseInt(result.record.publication_year);
                if (isNaN(year) || year < 1800 || year > new Date().getFullYear() + 1) {
                    result.warnings.push(`Invalid publication year: ${result.record.publication_year}`);
                }
            }
        }

        return result;
    }

    /**
     * Check if a record appears to be from books.csv
     * @param {Object} record - CSV record
     * @returns {boolean}
     */
    static isBooksCsvRecord(record) {
        const bookFields = ['title', 'author_full_name', 'isbn_asin', 'publisher'];
        return bookFields.some(field => field in record);
    }

    /**
     * Validate data before writing
     * @param {Array} data - Data to validate
     * @returns {Object} - {valid, errors}
     */
    static validateDataForWrite(data) {
        const result = {
            valid: true,
            errors: []
        };

        if (!Array.isArray(data)) {
            result.valid = false;
            result.errors.push('Data must be an array');
            return result;
        }

        if (data.length === 0) {
            result.valid = false;
            result.errors.push('Data array is empty');
            return result;
        }

        // Check if all records are non-null objects with the same structure
        if (!data[0] || typeof data[0] !== 'object' || Array.isArray(data[0])) {
            result.valid = false;
            result.errors.push('Record 1 must be a non-null object');
            return result;
        }

        const firstRecordKeys = Object.keys(data[0]).sort();
        for (let i = 1; i < data.length; i++) {
            if (!data[i] || typeof data[i] !== 'object' || Array.isArray(data[i])) {
                result.errors.push(`Record ${i + 1} must be a non-null object`);
                continue;
            }
            const currentKeys = Object.keys(data[i]).sort();
            if (JSON.stringify(firstRecordKeys) !== JSON.stringify(currentKeys)) {
                result.errors.push(`Record ${i + 1} has different structure than first record`);
            }
        }

        if (result.errors.length > 0) {
            result.valid = false;
        }

        return result;
    }

    /**
     * Default allowed directory for backup operations.
     * All file paths passed to createBackup must resolve within this directory.
     */
    static get ALLOWED_BACKUP_DIR() {
        return path.resolve(__dirname, '../../src/_data');
    }

    /**
     * Create a backup of existing file
     * @param {string} filePath - Original file path
     * @param {Object} [options] - Options
     * @param {string} [options.allowedDir] - Override allowed directory (for testing only)
     * @returns {string} - Backup file path
     * @throws {Error} If filePath resolves outside the allowed directory
     */
    static createBackup(filePath, options = {}) {
        // SECURITY: Validate filePath is within the allowed data directory
        // Prevents path traversal attacks (CWE-22, OWASP A01:2021)
        const resolvedPath = path.resolve(filePath);
        const baseDir = path.resolve(options.allowedDir || this.ALLOWED_BACKUP_DIR);

        if (!resolvedPath.startsWith(baseDir + path.sep) && resolvedPath !== baseDir) {
            throw new Error('Security: Invalid file path outside allowed directory');
        }

        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        // A backup written beside a wing file lands in src/_data/catalog/, which
        // the catalogue loader scans — every build then fails with "has no entry
        // in wings.json". Wing backups go to src/_data/backups/writes/, named
        // the way the scheduled backup job names its copies (catalog_<wing>_...).
        // Any other file is backed up beside itself.
        // The scheduled job's 30-day sweep of src/_data/backups/ reaches writes/ too.
        const dir = path.dirname(resolvedPath);
        const isWing = path.basename(dir) === 'catalog';
        const stem = isWing
            ? `catalog_${path.basename(resolvedPath, '.csv')}_backup_`
            : `${path.basename(resolvedPath, '.csv')}_backup_`;
        const backupDir = isWing ? path.join(path.dirname(dir), 'backups', 'writes') : dir;
        fs.mkdirSync(backupDir, { recursive: true });

        let backupPath = path.join(backupDir, `${stem}${timestamp}.csv`);
        let seq = 1;
        while (fs.existsSync(backupPath)) {
            backupPath = path.join(backupDir, `${stem}${timestamp}-${process.pid}-${seq}.csv`);
            seq++;
        }

        // Validate the generated backup path as well
        const resolvedBackup = path.resolve(backupPath);
        if (!resolvedBackup.startsWith(baseDir + path.sep) && resolvedBackup !== baseDir) {
            throw new Error('Security: Invalid backup path generated');
        }

        fs.copyFileSync(filePath, backupPath);
        this.pruneBackups(backupDir, stem);
        return backupPath;
    }

    /**
     * How many write backups to keep per file. Every write makes a full copy,
     * and nothing else removes them.
     */
    static get KEEP_BACKUPS() {
        return 20;
    }

    /**
     * Delete all but the newest KEEP_BACKUPS backups of one file. Only names of
     * the exact form `<stem><timestamp>.csv` (with optional collision suffix)
     * count, so a hand-named copy (`..._backup_before_cleanup.csv`) is never touched.
     * @param {string} backupDir - Directory the backups are in
     * @param {string} stem - File name up to and including `_backup_`
     * @param {number} [keep] - How many to keep
     * @returns {string[]} - Names of the files removed
     */
    static pruneBackups(backupDir, stem, keep = this.KEEP_BACKUPS) {
        const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d+-\d+)?\.csv$/;
        const all = fs.readdirSync(backupDir)
            .filter(name => name.startsWith(stem) && stamp.test(name.slice(stem.length)))
            .sort();
        const old = keep <= 0 ? all : all.slice(0, -keep);
        for (const name of old) {
            // Losing an old backup must never fail the write it follows.
            try { fs.unlinkSync(path.join(backupDir, name)); } catch { /* leave it */ }
        }
        return old;
    }

    /**
     * Attempt to recover from corrupted CSV
     * @param {string} filePath - Path to corrupted CSV
     * @param {Object} options - Parse options
     * @returns {Promise<Object>} - Recovery result
     */
    static async recoverFromCorruption(filePath, options = {}) {
        const result = {
            data: [],
            errors: [],
            stats: {
                totalRows: 0,
                validRows: 0,
                invalidRows: 0,
                correctedRows: 0
            }
        };

        try {
            // Try reading record by record, buffering multiline quoted fields
            // so valid embedded newlines aren't shredded.
            const content = fs.readFileSync(filePath, 'utf8');
            const lines = content.split('\n');

            if (lines.length === 0) {
                throw new Error('File is completely empty');
            }

            // Get headers from first line
            const headerLine = lines[0];
            let headers;
            try {
                headers = parseSync(headerLine, { columns: false, bom: true })[0];
            } catch (error) {
                throw new Error('Cannot parse header line');
            }
            if (!headers || !headers.length) {
                throw new Error('Cannot parse header line');
            }

            // Group lines into logical records based on balanced quote counts
            const MAX_MULTILINE_LINES = 50;
            let buffer = '';
            let bufferLines = 0;
            let startRow = 0;

            const flushRecord = (rawRecord, rowNum) => {
                const trimmed = rawRecord.trim();
                if (!trimmed) return;

                result.stats.totalRows++;

                try {
                    const parsedLine = parseSync(trimmed, { columns: false, relax_column_count: true })[0];

                    // Create record object
                    const record = {};
                    headers.forEach((header, index) => {
                        record[header] = parsedLine[index] || '';
                    });

                    // Validate and clean
                    const cleanRecord = this.validateAndCleanRecord(record, rowNum);
                    result.data.push(cleanRecord.record);

                    if (cleanRecord.corrected) {
                        result.stats.correctedRows++;
                    }
                    result.stats.validRows++;

                    if (cleanRecord.warnings.length > 0) {
                        result.errors.push({
                            row: rowNum,
                            type: 'warning',
                            warnings: cleanRecord.warnings
                        });
                    }
                } catch (lineError) {
                    result.stats.invalidRows++;
                    result.errors.push({
                        row: rowNum,
                        type: 'skipped',
                        message: `Skipped corrupted line: ${lineError.message}`,
                        line: trimmed.substring(0, 100) + (trimmed.length > 100 ? '...' : '')
                    });
                }
            };

            // Process remaining lines
            for (let i = 1; i < lines.length; i++) {
                const rawLine = lines[i];
                if (!buffer && !rawLine.trim()) continue;

                if (!buffer) {
                    startRow = i + 1;
                    buffer = rawLine;
                    bufferLines = 1;
                } else {
                    buffer += '\n' + rawLine;
                    bufferLines++;
                }

                const quoteCount = (buffer.match(/"/g) || []).length;
                const quotesBalanced = quoteCount % 2 === 0;
                if (quotesBalanced || bufferLines >= MAX_MULTILINE_LINES || i === lines.length - 1) {
                    flushRecord(buffer, startRow);
                    buffer = '';
                    bufferLines = 0;
                }
            }

            if (buffer) {
                flushRecord(buffer, startRow);
            }

            return result;
        } catch (error) {
            throw new Error(`Recovery failed: ${error.message}`);
        }
    }

    /**
     * Books.csv specific operations
     */

    /**
     * Read a catalogue CSV with specific handling
     * @param {string} csvPath - Path to a catalogue CSV (optional, defaults to the art wing)
     * @returns {Promise<Object>} - Books data with metadata
     */
    static async readBooks(csvPath = null) {
        const booksPath = csvPath || path.join(__dirname, '../../src/_data/catalog/art.csv');
        const result = await this.read(booksPath);

        // Add books-specific processing
        result.data = result.data.map(book => {
            // Ensure consistent author formatting
            if (!book.author_full_name && (book.author_first || book.author_last)) {
                book.author_full_name = `${book.author_first || ''} ${book.author_last || ''}`.trim();
            }

            // Clean ISBN (preserve ISBN-10 check digit 'X'/'x')
            if (book.isbn_asin) {
                book.isbn_asin = book.isbn_asin.toUpperCase().replace(/[^0-9A-Z]/g, '');
            }

            return book;
        });

        return result;
    }

    /**
     * The catalogue file a record lives in. Required lazily: catalog.js requires
     * this module, so a top-level require would be circular.
     *
     * With no explicit path, the id (or ISBN) decides the file — id 10042 is a
     * cryptology record and belongs in catalog/cryptology.csv, not catalog/art.csv.
     * An unresolvable identifier falls back to the default wing so the caller
     * still gets the familiar "Book not found" rather than a loader throw.
     * @param {string} identifier
     * @param {string|null} csvPath
     * @returns {string}
     */
    static resolveCatalogFile(identifier, csvPath = null) {
        if (csvPath) return csvPath;
        const fallback = path.join(__dirname, '../../src/_data/catalog/art.csv');
        const { fileForIdentifier, CatalogError } = require('./catalog');
        try {
            return fileForIdentifier(identifier)?.file || fallback;
        } catch (err) {
            if (err instanceof CatalogError || err?.name === 'CatalogError') {
                throw err;
            }
            return fallback;
        }
    }

    /**
     * Update a book record in the catalogue
     * @param {string} identifier - ISBN or book ID
     * @param {Object} updates - Fields to update
     * @param {string} csvPath - Explicit file (optional; otherwise routed by id)
     * @returns {Promise<Object>} - Update result
     */
    static async updateBook(identifier, updates, csvPath = null, options = {}) {
        const booksPath = this.resolveCatalogFile(identifier, csvPath);
        return this.withFileLock(booksPath, async () => {
            const readResult = await this.readBooks(booksPath);

            if (this.hasReadErrors(readResult)) {
                return {
                    success: false,
                    error: `Refusing to overwrite ${booksPath}: source CSV has read/parse errors`,
                    errors: readResult.errors
                };
            }

            // Find the book to update (accept numeric IDs and hyphenated/lowercase ISBNs)
            const wantId = String(identifier);
            const wantIsbn = wantId.toUpperCase().replace(/[^0-9A-Z]/g, '');
            const bookIndex = readResult.data.findIndex(book =>
                book.id === wantId || (wantIsbn && book.isbn_asin === wantIsbn)
            );

            if (bookIndex === -1) {
                return {
                    success: false,
                    error: `Book not found with identifier: ${identifier}`
                };
            }

            // Apply updates, restricted to columns the CSV already has. A stray
            // key becomes a brand-new column on every row at write time — every
            // catalogue file must stay exactly 37 columns.
            const validColumns = new Set(Object.keys(readResult.data[bookIndex]));
            const skippedKeys = Object.keys(updates).filter(key => !validColumns.has(key));
            const originalBook = { ...readResult.data[bookIndex] };
            Object.entries(updates).forEach(([key, value]) => {
                if (validColumns.has(key)) {
                    readResult.data[bookIndex][key] = typeof value === 'string'
                        ? this.sanitizeCSVField(value)
                        : value;
                }
            });

            // Write back to file (lock already held)
            const writeOpts = options.allowedDir
                ? { allowedDir: options.allowedDir, _lockHeld: true }
                : { _lockHeld: true };
            const writeResult = await this.write(booksPath, readResult.data, writeOpts);

            return {
                success: writeResult.success,
                errors: writeResult.errors,
                skippedKeys,
                backup: writeResult.backup,
                originalBook,
                updatedBook: readResult.data[bookIndex]
            };
        });
    }

    /**
     * Batch update multiple books.
     *
     * With no explicit path the batch is split by the file each identifier
     * resolves to and each file is read/written once, so one call can fix rows
     * in several wings. Counts and errors are merged; `backup` becomes a list
     * when more than one file was touched.
     * @param {Array} updates - Array of {identifier, updates} objects
     * @param {string} csvPath - Explicit file (optional; otherwise routed by id)
     * @returns {Promise<Object>} - Batch update result
     */
    static async batchUpdateBooks(updates, csvPath = null, options = {}) {
        if (!csvPath) {
            const byFile = new Map();
            for (const update of updates) {
                const file = this.resolveCatalogFile(update.identifier, null);
                if (!byFile.has(file)) byFile.set(file, []);
                byFile.get(file).push(update);
            }
            if (byFile.size > 1) {
                const merged = { successful: 0, failed: 0, errors: [], updatedBooks: [], backup: [] };
                for (const [file, group] of byFile) {
                    const r = await this.batchUpdateBooks(group, file, options);
                    merged.successful += r.successful;
                    merged.failed += r.failed;
                    merged.errors.push(...r.errors);
                    merged.updatedBooks.push(...r.updatedBooks);
                    if (r.backup) merged.backup.push(r.backup);
                    if (r.writeSuccess === false) merged.writeSuccess = false;
                    if (r.writeErrors) merged.writeErrors = [...(merged.writeErrors || []), ...r.writeErrors];
                }
                if (merged.writeSuccess === undefined && merged.successful > 0) merged.writeSuccess = true;
                return merged;
            }
            // Single file: fall through with it resolved, so the result shape
            // stays exactly what callers have always seen.
            csvPath = byFile.keys().next().value || null;
        }
        const booksPath = csvPath || path.join(__dirname, '../../src/_data/catalog/art.csv');

        return this.withFileLock(booksPath, async () => {
            const readResult = await this.readBooks(booksPath);

            if (this.hasReadErrors(readResult)) {
                return {
                    success: false,
                    writeSuccess: false,
                    successful: 0,
                    failed: updates.length,
                    error: `Refusing to overwrite ${booksPath}: source CSV has read/parse errors`,
                    errors: readResult.errors.map(e => e.message || JSON.stringify(e)),
                    updatedBooks: []
                };
            }

            const results = {
                successful: 0,
                failed: 0,
                errors: [],
                updatedBooks: []
            };

            // Apply all updates
            for (const update of updates) {
                const wantId = String(update.identifier);
                const wantIsbn = wantId.toUpperCase().replace(/[^0-9A-Z]/g, '');
                const bookIndex = readResult.data.findIndex(book =>
                    book.id === wantId || (wantIsbn && book.isbn_asin === wantIsbn)
                );

                if (bookIndex === -1) {
                    results.failed++;
                    results.errors.push(`Book not found: ${update.identifier}`);
                    continue;
                }

                // Same column guard as updateBook: never introduce new columns.
                const validColumns = new Set(Object.keys(readResult.data[bookIndex]));
                const skipped = Object.keys(update.updates).filter(key => !validColumns.has(key));
                if (skipped.length > 0) {
                    results.errors.push(`Skipped unknown columns for ${update.identifier}: ${skipped.join(', ')}`);
                }
                const originalBook = { ...readResult.data[bookIndex] };
                Object.entries(update.updates).forEach(([key, value]) => {
                    if (validColumns.has(key)) {
                        readResult.data[bookIndex][key] = typeof value === 'string'
                            ? this.sanitizeCSVField(value)
                            : value;
                    }
                });

                results.successful++;
                results.updatedBooks.push({
                    identifier: update.identifier,
                    original: originalBook,
                    updated: readResult.data[bookIndex]
                });
            }

            // Write back to file if any updates were successful (lock already held)
            if (results.successful > 0) {
                const writeOpts = options.allowedDir
                    ? { allowedDir: options.allowedDir, _lockHeld: true }
                    : { _lockHeld: true };
                const writeResult = await this.write(booksPath, readResult.data, writeOpts);
                results.writeSuccess = writeResult.success;
                results.writeErrors = writeResult.errors;
                results.backup = writeResult.backup;
            }

            return results;
        });
    }

    /**
     * Find books missing covers
     * @param {string} csvPath - Path to a catalogue CSV (optional, defaults to the art wing)
     * @returns {Promise<Array>} - Books without cover images
     */
    static async findBooksWithoutCovers(csvPath = null) {
        const readResult = await this.readBooks(csvPath);

        return readResult.data.filter(book => {
            const imageUrl = book.image_url || book.cover_image || '';
            return !imageUrl || imageUrl.trim() === '' || imageUrl.toLowerCase() === 'null';
        });
    }

    /**
     * Get books by author
     * @param {string} authorName - Author name (partial match)
     * @param {string} csvPath - Path to a catalogue CSV (optional, defaults to the art wing)
     * @returns {Promise<Array>} - Matching books
     */
    static async getBooksByAuthor(authorName, csvPath = null) {
        const readResult = await this.readBooks(csvPath);
        const authorLower = authorName.toLowerCase();

        return readResult.data.filter(book => {
            const fullName = (book.author_full_name || '').toLowerCase();
            const firstName = (book.author_first || '').toLowerCase();
            const lastName = (book.author_last || '').toLowerCase();

            return fullName.includes(authorLower) ||
                   firstName.includes(authorLower) ||
                   lastName.includes(authorLower);
        });
    }

    /**
     * Synchronous read for Eleventy and other sync contexts
     * @param {string} csvPath - Path to CSV file
     * @returns {Object} - {data: Array, errors: Array, stats: Object}
     */
    static readBooksSync(csvPath = null) {
        const booksPath = csvPath || path.join(__dirname, '../../src/_data/catalog/art.csv');

        try {
            const content = fs.readFileSync(booksPath, 'utf8');

            // Use synchronous CSV parsing
            const records = parseSync(content, {
                columns: true,
                skip_empty_lines: true,
                trim: true,
                relax_column_count: true,
                quote: '"',
                escape: '"'
            });

            const result = {
                data: [],
                errors: [],
                stats: {
                    totalRows: records.length,
                    validRows: 0,
                    invalidRows: 0,
                    correctedRows: 0
                }
            };

            // Process each record
            records.forEach((record, index) => {
                try {
                    const cleanRecord = this.validateAndCleanRecord(record, index + 1);
                    result.data.push(cleanRecord.record);

                    if (cleanRecord.corrected) {
                        result.stats.correctedRows++;
                    }
                    result.stats.validRows++;

                    if (cleanRecord.warnings.length > 0) {
                        result.errors.push({
                            row: index + 1,
                            type: 'warning',
                            warnings: cleanRecord.warnings
                        });
                    }
                } catch (error) {
                    result.stats.invalidRows++;
                    result.errors.push({
                        row: index + 1,
                        type: 'error',
                        message: error.message,
                        record: record
                    });
                }
            });

            // Apply books-specific processing
            result.data = result.data.map(book => {
                // Ensure consistent author formatting
                if (!book.author_full_name && (book.author_first || book.author_last)) {
                    book.author_full_name = `${book.author_first || ''} ${book.author_last || ''}`.trim();
                }

                // Clean ISBN (preserve ISBN-10 check digit 'X'/'x')
                if (book.isbn_asin) {
                    book.isbn_asin = book.isbn_asin.toUpperCase().replace(/[^0-9A-Z]/g, '');
                }

                return book;
            });

            return result;
        } catch (error) {
            return {
                data: [],
                errors: [{ type: 'fatal', message: error.message }],
                stats: { totalRows: 0, validRows: 0, invalidRows: 0, correctedRows: 0 }
            };
        }
    }
}

module.exports = CSVHandler;