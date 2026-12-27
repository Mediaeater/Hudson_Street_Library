/**
 * Security Tests: SSRF Protection and Timeout Enforcement
 *
 * Covers:
 *  - validateURL whitelist (OWASP A10:2021 SSRF)
 *  - _httpRequest timeout and size limits (OWASP A05:2021)
 *  - _downloadFile URL validation and redirect handling
 *
 * These tests run entirely in-process against the exported validateURL
 * function and, where needed, against a local HTTPS stub. No real network
 * calls are made.
 */

const { describe, it, beforeEach, afterEach } = require('mocha');
const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { validateURL, ALLOWED_HOSTS, BookAPIClient } = require('../../scripts/utils/book-api-client');

// ---------------------------------------------------------------------------
// 1. validateURL -- SSRF whitelist
// ---------------------------------------------------------------------------
describe('SSRF Protection - validateURL', () => {

    // --- Protocol enforcement ---

    it('should reject plain HTTP URLs', () => {
        assert.throws(
            () => validateURL('http://www.googleapis.com/books/v1/volumes'),
            /Only HTTPS URLs are allowed/
        );
    });

    it('should reject FTP URLs', () => {
        assert.throws(
            () => validateURL('ftp://www.googleapis.com/file'),
            /Only HTTPS URLs are allowed/
        );
    });

    it('should reject file:// URLs', () => {
        assert.throws(
            () => validateURL('file:///etc/passwd'),
            /Only HTTPS URLs are allowed/
        );
    });

    // --- Host whitelist ---

    it('should reject hosts not on the whitelist', () => {
        assert.throws(
            () => validateURL('https://evil.com/steal-data'),
            /Host not allowed: evil\.com/
        );
    });

    it('should reject a subdomain of an allowed host', () => {
        // "api.openlibrary.org" is not the same as "openlibrary.org"
        assert.throws(
            () => validateURL('https://api.openlibrary.org/something'),
            /Host not allowed/
        );
    });

    it('should accept all explicitly whitelisted hosts', () => {
        const testPaths = {
            'www.googleapis.com': '/books/v1/volumes?q=test',
            'openlibrary.org': '/api/books?bibkeys=ISBN:123',
            'covers.openlibrary.org': '/b/isbn/123-L.jpg',
            'covers.oclc.org': '/ImageWebSvc/oCoverView.asmx',
            'covers.librarything.com': '/devkey/large/isbn/123',
            'books.google.com': '/books?id=abc'
        };

        for (const [host, pathStr] of Object.entries(testPaths)) {
            const url = `https://${host}${pathStr}`;
            const result = validateURL(url);
            assert.strictEqual(typeof result, 'string', `Expected string for ${host}`);
            assert.ok(result.startsWith('https://'), `Result should be HTTPS for ${host}`);
        }
    });

    // --- Internal / private network blocking ---

    it('should reject localhost', () => {
        assert.throws(
            () => validateURL('https://localhost:8080/internal'),
            /Internal network access denied/
        );
    });

    it('should reject 127.x.x.x loopback addresses', () => {
        assert.throws(
            () => validateURL('https://127.0.0.1/'),
            /Internal network access denied/
        );
        assert.throws(
            () => validateURL('https://127.0.0.2:9200/'),
            /Internal network access denied/
        );
    });

    it('should reject 10.x.x.x private range', () => {
        assert.throws(
            () => validateURL('https://10.0.0.1/admin'),
            /Internal network access denied/
        );
    });

    it('should reject 192.168.x.x private range', () => {
        assert.throws(
            () => validateURL('https://192.168.1.1/router'),
            /Internal network access denied/
        );
    });

    it('should reject 172.16-31.x.x private range', () => {
        assert.throws(
            () => validateURL('https://172.16.0.1/internal'),
            /Internal network access denied/
        );
        assert.throws(
            () => validateURL('https://172.31.255.255/internal'),
            /Internal network access denied/
        );
    });

    it('should reject 169.254.x.x link-local addresses', () => {
        assert.throws(
            () => validateURL('https://169.254.169.254/latest/meta-data/'),
            /Internal network access denied/
        );
    });

    it('should reject 0.0.0.0', () => {
        assert.throws(
            () => validateURL('https://0.0.0.0/'),
            /Internal network access denied/
        );
    });

    // --- Malformed input ---

    it('should reject completely invalid URLs', () => {
        assert.throws(
            () => validateURL('not-a-url'),
            /Malformed URL/
        );
    });

    it('should reject empty strings', () => {
        assert.throws(
            () => validateURL(''),
            /Malformed URL/
        );
    });
});

// ---------------------------------------------------------------------------
// 2. ALLOWED_HOSTS export sanity check
// ---------------------------------------------------------------------------
describe('ALLOWED_HOSTS configuration', () => {

    it('should be a non-empty array', () => {
        assert.ok(Array.isArray(ALLOWED_HOSTS));
        assert.ok(ALLOWED_HOSTS.length > 0);
    });

    it('should contain only lowercase hostnames with no protocols', () => {
        for (const host of ALLOWED_HOSTS) {
            assert.ok(!host.includes('://'), `Host should not include protocol: ${host}`);
            assert.strictEqual(host, host.toLowerCase(), `Host should be lowercase: ${host}`);
        }
    });

    it('should include the four core API hosts', () => {
        const required = [
            'www.googleapis.com',
            'openlibrary.org',
            'covers.oclc.org',
            'covers.librarything.com'
        ];
        for (const host of required) {
            assert.ok(ALLOWED_HOSTS.includes(host), `Missing required host: ${host}`);
        }
    });
});

// ---------------------------------------------------------------------------
// 3. _httpRequest -- timeout and size controls (in-process stubbed https.request)
// ---------------------------------------------------------------------------
describe('_httpRequest timeout and size enforcement', () => {
    let originalRequest;
    let client;

    beforeEach(() => {
        originalRequest = https.request;
        client = new BookAPIClient({
            request: {
                timeout: 100,
                userAgent: 'SecurityTest/1.0'
            }
        });
    });

    afterEach(() => {
        https.request = originalRequest;
    });

    it('should expose a _httpRequest method', () => {
        assert.strictEqual(typeof client._httpRequest, 'function');
    });

    it('should reject on connection timeout when server never responds', async () => {
        let destroyed = false;
        https.request = () => {
            const req = new EventEmitter();
            req.end = () => {};
            req.destroy = () => { destroyed = true; };
            return req;
        };

        const fastClient = new BookAPIClient({
            request: { timeout: 50, userAgent: 'SecurityTest/1.0' }
        });

        await assert.rejects(
            () => fastClient._httpRequest('https://openlibrary.org/slow'),
            /Connection timeout/
        );
        assert.strictEqual(destroyed, true, 'Request socket should be destroyed on timeout');
    });

    it('should reject responses exceeding the 10 MB size cap', async () => {
        let destroyed = false;
        https.request = (_url, _opts, cb) => {
            const req = new EventEmitter();
            req.destroy = () => { destroyed = true; };
            req.end = () => {
                const res = new EventEmitter();
                res.statusCode = 200;
                res.statusMessage = 'OK';
                res.resume = () => {};
                res.destroy = () => {};
                process.nextTick(() => {
                    cb(res);
                    const oneMb = Buffer.alloc(1024 * 1024, 0x41);
                    for (let i = 0; i < 11 && !destroyed; i++) {
                        res.emit('data', oneMb);
                    }
                });
            };
            return req;
        };

        await assert.rejects(
            () => client._httpRequest('https://openlibrary.org/huge'),
            /Response too large \(>10 MB\)/
        );
        assert.strictEqual(destroyed, true, 'Request should be destroyed once size cap is exceeded');
    });
});

// ---------------------------------------------------------------------------
// 4. _downloadFile -- URL validation, redirect limits, and temp file cleanup
// ---------------------------------------------------------------------------
describe('_downloadFile SSRF and redirect protection', () => {
    let originalGet;
    let client;
    let tmpDir;

    function mockResponse(statusCode, headers = {}) {
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.headers = headers;
        res.resume = () => {};
        res.destroy = () => {};
        return res;
    }

    beforeEach(() => {
        originalGet = https.get;
        client = new BookAPIClient({ request: { maxRedirects: 3 } });
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-sec-'));
    });

    afterEach(() => {
        https.get = originalGet;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should reject downloads from non-whitelisted hosts', async () => {
        const dest = path.join(tmpDir, 'blocked.jpg');
        await assert.rejects(
            () => client._downloadFile('https://evil.com/malware.jpg', dest),
            (err) => {
                assert.ok(err.message.includes('SSRF blocked'), `Unexpected: ${err.message}`);
                assert.ok(err.message.includes('Host not allowed'), `Unexpected: ${err.message}`);
                return true;
            }
        );
        assert.strictEqual(fs.existsSync(dest), false, 'Should not create file when SSRF gate rejects');
    });

    it('should reject downloads over plain HTTP', async () => {
        const dest = path.join(tmpDir, 'http.jpg');
        await assert.rejects(
            () => client._downloadFile('http://www.googleapis.com/image.jpg', dest),
            /SSRF blocked:.*HTTPS/
        );
        assert.strictEqual(fs.existsSync(dest), false);
    });

    it('should reject downloads targeting localhost', async () => {
        const dest = path.join(tmpDir, 'localhost.jpg');
        await assert.rejects(
            () => client._downloadFile('https://localhost:8080/secret', dest),
            /SSRF blocked/
        );
        assert.strictEqual(fs.existsSync(dest), false);
    });

    it('should reject downloads targeting cloud metadata endpoint', async () => {
        const dest = path.join(tmpDir, 'metadata.jpg');
        await assert.rejects(
            () => client._downloadFile('https://169.254.169.254/latest/meta-data/', dest),
            /SSRF blocked/
        );
        assert.strictEqual(fs.existsSync(dest), false);
    });

    it('should enforce a maximum redirect count without live network calls', async () => {
        let hops = 0;
        https.get = (_url, _opts, cb) => {
            hops++;
            const req = new EventEmitter();
            req.destroy = () => {};
            const res = mockResponse(302, {
                location: `https://covers.openlibrary.org/b/isbn/hop-${hops}.jpg`
            });
            process.nextTick(() => cb(res));
            return req;
        };

        const dest = path.join(tmpDir, 'redirect-loop.jpg');
        await assert.rejects(
            () => client._downloadFile('https://covers.openlibrary.org/b/isbn/123-L.jpg', dest),
            /Too many redirects \(>3\)/
        );
        assert.strictEqual(hops, 4, 'Should stop after initial request + 3 allowed redirects');
        assert.deepStrictEqual(fs.readdirSync(tmpDir), [], 'No temp files should remain after failed redirects');
    });

    it('should block redirects to non-whitelisted hosts', async () => {
        https.get = (_url, _opts, cb) => {
            const req = new EventEmitter();
            req.destroy = () => {};
            const res = mockResponse(302, { location: 'https://evil.com/payload.jpg' });
            process.nextTick(() => cb(res));
            return req;
        };

        const dest = path.join(tmpDir, 'unsafe-redirect.jpg');
        await assert.rejects(
            () => client._downloadFile('https://covers.openlibrary.org/b/isbn/123-L.jpg', dest),
            /Unsafe redirect blocked/
        );
        assert.deepStrictEqual(fs.readdirSync(tmpDir), []);
    });

    it('should clean up temp download files when download fails', async () => {
        https.get = (_url, _opts, cb) => {
            const req = new EventEmitter();
            req.destroy = () => {};
            const res = mockResponse(500);
            process.nextTick(() => cb(res));
            return req;
        };

        const filename = 'failed_cover.jpg';
        await assert.rejects(
            () => client.downloadImage(
                'https://covers.openlibrary.org/b/isbn/123-L.jpg',
                { title: 'Test', author_last: 'Author', isbn_asin: '1234567890' },
                { outputDir: tmpDir, filename, overwrite: true }
            ),
            /Download failed: HTTP 500/
        );
        assert.deepStrictEqual(
            fs.readdirSync(tmpDir),
            [],
            'No partial or temporary download files should remain in tmpDir'
        );
    });
});

// ---------------------------------------------------------------------------
// 5. BookAPIClient constructor -- config defaults
// ---------------------------------------------------------------------------
describe('BookAPIClient security defaults', () => {

    it('should set a default request timeout', () => {
        const client = new BookAPIClient();
        assert.strictEqual(client.config.request.timeout, 15000);
    });

    it('should set a default maxRedirects', () => {
        const client = new BookAPIClient();
        assert.strictEqual(client.config.request.maxRedirects, 5);
    });

    it('should allow overriding timeout via constructor', () => {
        const client = new BookAPIClient({ request: { timeout: 5000 } });
        assert.strictEqual(client.config.request.timeout, 5000);
    });
});
