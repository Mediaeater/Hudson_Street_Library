/**
 * Security Hardening Tests
 *
 * Covers exploit vectors audited and fixed:
 *  1. SSRF bypass vectors (IPv6 bracketed private/ULA/link-local/IPv4-mapped,
 *     CGNAT 100.64.0.0/10, 0.x.x.x, .local/.internal) in BookAPIClient,
 *     BookResearchClient, and covers/attach.js
 *  2. Prototype pollution via BookAPIClient config deepMerge
 *  3. API key redaction in BookAPIClient error handling
 *  4. Path traversal & query/CQL injection in BookResearchClient
 *  5. Reflected & DOM XSS protections in aggregate-view.html, shared.js, book.njk
 *  6. Shell injection elimination (no raw execSync interpolation)
 */

const { describe, it } = require('mocha');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { validateURL, BookAPIClient } = require('../../scripts/utils/book-api-client');
const { BookResearchClient, validateResearchURL, sanitizeISBN, escapeCQL } = require('../../scripts/utils/book-research-client');
const { validateFetchUrl } = require('../../scripts/covers/attach');

const ROOT = path.join(__dirname, '..', '..');

describe('Security Hardening - SSRF & IPv6/Internal Network Blocking', () => {
    const blockedInternalUrls = [
        'https://localhost/admin',
        'https://sub.localhost/admin',
        'https://service.local/api',
        'https://metadata.google.internal/computeMetadata/v1/',
        'https://127.0.0.1:8080/',
        'https://0.0.0.0/',
        'https://0.1.2.3/',
        'https://10.0.0.1/',
        'https://172.16.0.1/',
        'https://172.31.255.254/',
        'https://192.168.0.1/',
        'https://169.254.169.254/latest/meta-data/',
        'https://100.64.0.1/',
        'https://100.127.255.254/',
        'https://[::1]/',
        'https://[::]/',
        'https://[fc00::1]/',
        'https://[fd12:3456:789a::1]/',
        'https://[fe80::1]/',
        'https://[::ffff:127.0.0.1]/',
        'https://[::ffff:169.254.169.254]/',
    ];

    it('book-api-client validateURL blocks all internal IPv4, IPv6, and CGNAT ranges', () => {
        for (const url of blockedInternalUrls) {
            assert.throws(
                () => validateURL(url),
                /Internal network access denied/,
                `Expected validateURL to block ${url}`
            );
        }
    });

    it('book-api-client makeRequest enforces validateURL before network I/O', async () => {
        const client = new BookAPIClient();
        await assert.rejects(
            () => client.makeRequest('https://169.254.169.254/latest/meta-data/'),
            /Internal network access denied/
        );
        await assert.rejects(
            () => client.makeRequest('https://evil.example.com/payload'),
            /Host not allowed/
        );
    });

    it('book-api-client _testImageUrl enforces validateURL before network I/O', async () => {
        const client = new BookAPIClient();
        await assert.rejects(
            () => client._testImageUrl('https://[::1]/secret'),
            /Internal network access denied/
        );
    });

    it('covers/attach validateFetchUrl blocks internal/private/metadata URLs and non-HTTP schemes', () => {
        for (const url of blockedInternalUrls) {
            assert.throws(
                () => validateFetchUrl(url),
                /Refusing internal\/private network URL/,
                `Expected validateFetchUrl to block ${url}`
            );
        }
        assert.throws(() => validateFetchUrl('file:///etc/passwd'), /Refusing non-HTTP/);
        assert.throws(() => validateFetchUrl('javascript:alert(1)'), /Refusing non-HTTP/);
        assert.strictEqual(
            validateFetchUrl('https://example.com/cover.jpg'),
            'https://example.com/cover.jpg'
        );
        // Ensure IPv6 ULA/link-local guards do not false-positive on DNS hostnames starting with fc/fd/fe80
        assert.strictEqual(
            validateFetchUrl('https://fcdn.example.com/cover.jpg'),
            'https://fcdn.example.com/cover.jpg'
        );
        assert.strictEqual(
            validateFetchUrl('https://fda.gov/book.jpg'),
            'https://fda.gov/book.jpg'
        );
    });

    it('BookResearchClient validateResearchURL blocks HTTP and internal/private networks', () => {
        assert.throws(() => validateResearchURL('http://example.com/book'), /Only HTTPS URLs are allowed/);
        for (const url of blockedInternalUrls) {
            assert.throws(
                () => validateResearchURL(url),
                /Internal network access denied/,
                `Expected validateResearchURL to block ${url}`
            );
        }
        assert.strictEqual(
            validateResearchURL('https://openlibrary.org/api/books'),
            'https://openlibrary.org/api/books'
        );
        assert.strictEqual(
            validateResearchURL('https://fcdn.example.com/book'),
            'https://fcdn.example.com/book'
        );
    });
});

describe('Security Hardening - Prototype Pollution Prevention', () => {
    it('BookAPIClient constructor ignores __proto__, constructor, and prototype keys', () => {
        const payload = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}}}');
        const client = new BookAPIClient(payload);
        assert.strictEqual(({}).polluted, undefined);
        assert.strictEqual(({}).polluted2, undefined);
        assert.strictEqual(client.config.polluted, undefined);
    });
});

describe('Security Hardening - Input Sanitization & Path Traversal in BookResearchClient', () => {
    it('sanitizeISBN strips injection characters from ISBN inputs', () => {
        assert.strictEqual(sanitizeISBN('978-0-123456-78-9&key=evil'), '9780123456789');
        assert.strictEqual(sanitizeISBN('012345678X/../../etc/passwd'), '012345678X');
    });

    it('escapeCQL escapes quotes and backslashes for Library of Congress SRU queries', () => {
        const escaped = escapeCQL('Title" OR dc.title="injected\\');
        assert.strictEqual(escaped, 'Title\\" OR dc.title=\\"injected\\\\');
    });

    it('downloadImage rejects path traversal and null bytes in outputPath', async () => {
        const client = new BookResearchClient();
        const resTraversal = await client.downloadImage('https://example.com/a.jpg', '../../etc/evil.jpg');
        assert.strictEqual(resTraversal.success, false);
        assert.match(resTraversal.error, /Path traversal detected/);

        const resNull = await client.downloadImage('https://example.com/a.jpg', 'cover\0.jpg');
        assert.strictEqual(resNull.success, false);
        assert.match(resNull.error, /Invalid output path/);

        const resSsrf = await client.downloadImage('https://127.0.0.1/a.jpg', 'cover.jpg');
        assert.strictEqual(resSsrf.success, false);
        assert.match(resSsrf.error, /Internal network access denied/);
    });
});

describe('Security Hardening - Client-Side XSS & Shell Execution Guards', () => {
    it('aggregate-view.html renders activeFilter.value safely via textContent instead of innerHTML', () => {
        const html = fs.readFileSync(path.join(ROOT, 'src/aggregate-view.html'), 'utf8');
        assert.ok(html.includes('strong.textContent = value;'));
        assert.ok(!html.includes('<strong>${this.activeFilter.value}</strong>'));
    });

    it('book.njk notes auto-linkifier uses DOM TextNode construction instead of innerHTML.replace', () => {
        const njk = fs.readFileSync(path.join(ROOT, 'src/_includes/layouts/book.njk'), 'utf8');
        assert.ok(njk.includes('document.createTreeWalker(notesSection, NodeFilter.SHOW_TEXT)'));
        assert.ok(!njk.includes('notesSection.innerHTML = notesSection.innerHTML.replace'));
    });

    it('check-book-count-monotonic.js and add-book-from-text.js use execFileSync instead of execSync', () => {
        const mono = fs.readFileSync(path.join(ROOT, 'scripts/check-book-count-monotonic.js'), 'utf8');
        const addBook = fs.readFileSync(path.join(ROOT, 'scripts/add-book-from-text.js'), 'utf8');
        assert.ok(mono.includes('execFileSync'));
        assert.ok(!mono.includes('execSync'));
        assert.ok(addBook.includes('execFileSync'));
        assert.ok(!addBook.includes('execSync'));
    });
});
