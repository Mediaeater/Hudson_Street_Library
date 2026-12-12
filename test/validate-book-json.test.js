/**
 * Unit tests for scripts/validate-book-json.js (pre-ingest Step 3 gate)
 */

const { describe, it } = require('mocha');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validateBookJson } = require('../scripts/validate-book-json');

function validRecord(overrides = {}) {
    return {
        page_slug: 'doe_sample-book_9999',
        title: 'Sample Book',
        authors: [{ name: 'Jane Doe', first: 'Jane', last: 'Doe', url: 'https://janedoe.example.com' }],
        publisher: { name: 'Example Press', url: 'https://examplepress.com/books/sample-book' },
        year: 2026,
        isbn: '9780123456786',
        format: 'Hardcover',
        tags: ['Photography', 'Monographs'],
        description: {
            main: 'A short fallback summary.',
            extended: '<p>A concise framing sentence that explains what the book is and why it matters.</p><p class="mt-6">The monograph collects ninety plates made between 2018 and 2025 across three coastal towns, printed in tritone on uncoated stock with an essay by the curator.</p><p class="mt-6">Jane Doe has published four previous monographs with independent European presses, extending her long-running study of vernacular coastal architecture.</p>'
        },
        research_log: {
            sources_checked: ['Publisher website']
        },
        height_cm: 24,
        width_cm: 18,
        ...overrides,
    };
}

describe('validate-book-json pre-ingest gate', () => {
    it('passes a well-formed record', () => {
        const res = validateBookJson(validRecord());
        assert.strictEqual(res.valid, true, res.errors.join('; '));
        assert.strictEqual(res.errors.length, 0);
    });

    it('rejects pre-assigned id and price fields', () => {
        const res = validateBookJson(validRecord({ id: 2500, price: '$45.00' }));
        assert.strictEqual(res.valid, false);
        assert.ok(res.errors.some(e => e.includes('"id" must be absent')));
        assert.ok(res.errors.some(e => e.includes('"price" must never be stored')));
    });

    it('rejects malformed research_log and non-array tags that crash ingest on .join', () => {
        const res = validateBookJson(validRecord({
            research_log: 'checked publisher',
            tags: 'Photography; Art'
        }));
        assert.strictEqual(res.valid, false);
        assert.ok(res.errors.some(e => e.includes('research_log')));
        assert.ok(res.errors.some(e => e.includes('"tags" must be an array')));
    });

    it('rejects missing authors[0].last and missing authors[].name', () => {
        const res = validateBookJson(validRecord({
            authors: [{ first: 'Yanchu' }]
        }));
        assert.strictEqual(res.valid, false);
        assert.ok(res.errors.some(e => e.includes('authors[0].name')));
        assert.ok(res.errors.some(e => e.includes('authors[0].last')));
    });

    it('rejects edition text in subtitle and single-blob long descriptions', () => {
        const res = validateBookJson(validRecord({
            subtitle: 'Expanded Edition',
            description: {
                extended: 'A'.repeat(600)
            }
        }));
        assert.strictEqual(res.valid, false);
        assert.ok(res.errors.some(e => e.includes('edition text')));
        assert.ok(res.errors.some(e => e.includes('single-blob')));
    });

    it('validates cover_image.local_path prefix, existence, and size', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'book-json-test-'));
        try {
            const booksDir = path.join(tmpDir, 'assets', 'images', 'books');
            fs.mkdirSync(booksDir, { recursive: true });
            const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3000, 0x01)]);
            fs.writeFileSync(path.join(booksDir, 'doe_jane_sample_book.jpg'), fakeJpeg);

            const ok = validateBookJson(
                validRecord({ cover_image: { local_path: '/assets/images/books/doe_jane_sample_book.jpg' } }),
                { srcDir: tmpDir }
            );
            assert.strictEqual(ok.valid, true, ok.errors.join('; '));

            const badPrefix = validateBookJson(
                validRecord({ cover_image: { local_path: 'assets/images/books/doe_jane_sample_book.jpg' } }),
                { srcDir: tmpDir }
            );
            assert.strictEqual(badPrefix.valid, false);
            assert.ok(badPrefix.errors.some(e => e.includes('must start with "/assets/images/books/"')));

            const missing = validateBookJson(
                validRecord({ cover_image: { local_path: '/assets/images/books/does_not_exist.jpg' } }),
                { srcDir: tmpDir }
            );
            assert.strictEqual(missing.valid, false);
            assert.ok(missing.errors.some(e => e.includes('does not exist on disk')));
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
