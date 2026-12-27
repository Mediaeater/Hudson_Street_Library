(function (root) {
    'use strict';

    const PLACEHOLDER_COVER = '/assets/images/placeholder-book.svg';

    // Single-pass CSV parser that respects quoted fields containing newlines.
    function parseCSVStream(csvText) {
        const rows = [];
        let row = [];
        let current = '';
        let inQuotes = false;

        for (let i = 0; i < csvText.length; i++) {
            const char = csvText[i];
            const nextChar = csvText[i + 1];

            if (char === '"') {
                if (inQuotes && nextChar === '"') {
                    current += '"';
                    i++;
                } else {
                    inQuotes = !inQuotes;
                }
            } else if (char === ',' && !inQuotes) {
                row.push(current);
                current = '';
            } else if ((char === '\n' || char === '\r') && !inQuotes) {
                if (char === '\r' && nextChar === '\n') i++;
                row.push(current);
                current = '';
                if (row.length > 1 || row[0] !== '') rows.push(row);
                row = [];
            } else {
                current += char;
            }
        }

        if (current !== '' || row.length > 0) {
            row.push(current);
            if (row.length > 1 || row[0] !== '') rows.push(row);
        }

        return rows;
    }

    function parseCSV(csvText, { requireExactColumns = false, trimValues = false, requireTitle = false } = {}) {
        try {
            const rows = parseCSVStream(csvText);
            if (rows.length < 2) {
                return [];
            }

            const headers = trimValues ? rows[0].map(h => h.trim()) : rows[0];
            const books = [];

            for (let i = 1; i < rows.length; i++) {
                const values = rows[i];
                if (requireExactColumns) {
                    if (values.length !== headers.length) continue;
                } else {
                    if (values.length < 5) continue;
                }

                const book = {};
                headers.forEach((header, index) => {
                    const raw = values[index] !== undefined ? values[index] : '';
                    book[header] = trimValues ? raw.trim() : raw;
                });

                if (!requireTitle || (book.title && book.title !== 'NULL')) {
                    books.push(book);
                }
            }

            return books;
        } catch (error) {
            console.error('CSV parsing error:', error);
            return [];
        }
    }

    function escapeHtml(text) {
        return String(text ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    // Descriptions in the CSV contain editorial HTML (<p>, <em>, etc.);
    // strip tags via DOMParser (inert: no script execution or image fetches).
    function stripHtml(text) {
        if (!text) return '';
        const doc = new DOMParser().parseFromString(String(text), 'text/html');
        return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function hasRealCover(book) {
        const u = (book && book.image_url || '').trim();
        return Boolean(u) && u !== 'NULL' && u !== 'null' && !/\/placeholder-book[^/]*\.svg$/.test(u);
    }

    function generateCoverImagePath(book) {
        return hasRealCover(book) ? book.image_url.trim() : PLACEHOLDER_COVER;
    }

    function generateBookPageUrl(book, bookUrls) {
        const canonical = bookUrls && bookUrls[String(book.id)];
        if (canonical) return canonical;

        // Fallback matching Eleventy's slugify behavior (strict: true)
        const slugifyText = (text) => (text || '')
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/&/g, 'and')
            .replace(/['’]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');

        const author = slugifyText(book.author_last || 'unknown');
        const title = slugifyText(book.title || 'untitled');
        const id = book.id || '';

        return `/books/${author}_${title}_${id}/`;
    }

    // accession_no in the CSV is inconsistently formatted: some entries are
    // ISO dates ("2026-04-19"), others use month names ("October 29, 2025"),
    // month-year ("October 2024"), or seasons ("Summer 2023"). Normalize to
    // YYYY-MM-DD so string comparison gives correct chronological order.
    function normalizeAccessionDate(v) {
        if (!v || v === 'NULL') return null;
        const s = String(v).trim();
        if (!s) return null;

        const pad = n => String(n).padStart(2, '0');
        const monthIndex = name => {
            const months = ['january', 'february', 'march', 'april', 'may', 'june',
                            'july', 'august', 'september', 'october', 'november', 'december'];
            const short = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
            const lc = name.toLowerCase();
            let i = months.indexOf(lc);
            if (i < 0) i = short.indexOf(lc);
            return i >= 0 ? i + 1 : null;
        };
        const seasons = { spring: 3, summer: 6, fall: 9, autumn: 9, winter: 12 };

        let m;
        if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {
            return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
        }
        if ((m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/))) {
            const mi = monthIndex(m[1]);
            if (mi) return `${m[3]}-${pad(mi)}-${pad(m[2])}`;
        }
        if ((m = s.match(/^([A-Za-z]+)\s+(\d{4})$/))) {
            const mi = monthIndex(m[1]);
            if (mi) return `${m[2]}-${pad(mi)}-01`;
            const si = seasons[m[1].toLowerCase()];
            if (si) return `${m[2]}-${pad(si)}-01`;
        }
        if ((m = s.match(/^(\d{4})$/))) {
            return `${m[1]}-01-01`;
        }
        return null;
    }

    const api = {
        PLACEHOLDER_COVER,
        parseCSVStream,
        parseCSV,
        escapeHtml,
        stripHtml,
        hasRealCover,
        generateCoverImagePath,
        generateBookPageUrl,
        normalizeAccessionDate
    };

    root.CatalogSearchUtils = api;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
