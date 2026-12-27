/**
 * Consolidated Book API Client
 *
 * This module consolidates and replaces duplicate API logic from:
 * - acquire-covers.js (lines 306-398)
 * - scripts/image-pipeline/modules/finder.js (lines 70-147)
 *
 * Features:
 * - Unified API client for Google Books, LibraryThing, Open Library, and WorldCat
 * - Consistent error handling and exponential backoff retry logic
 * - Shared rate limiter for all API calls
 * - Caching mechanism to prevent re-downloading
 * - Integration with shared configuration from image-core.js
 * - Support for both strict and non-strict matching modes
 * - Environment variable support for API keys (LIBRARY_THING_API_KEY)
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');
const { promisify } = require('util');
const { IMAGE_CONFIG, generateStandardFilename, validateImage, checkImageExists } = require('./image-core');

// --- SSRF Protection ---
// Whitelist of hosts this client is allowed to contact.
// Any request to a host not on this list will be rejected.
// OWASP ref: https://owasp.org/Top10/A10_2021-Server-Side_Request_Forgery_%28SSRF%29/
const ALLOWED_HOSTS = [
    'www.googleapis.com',
    'openlibrary.org',
    'covers.openlibrary.org',
    'covers.oclc.org',
    'covers.librarything.com',
    'books.google.com'
];

/**
 * Validate a URL against the security policy.
 *
 * Rules enforced (order matters):
 *  1. Protocol must be HTTPS (no plaintext HTTP).
 *  2. Hostname must not be a private/internal/loopback address.
 *     This check runs first so that an attacker cannot sneak a private
 *     IP onto the whitelist or bypass it via DNS rebinding.
 *  3. Hostname must appear in ALLOWED_HOSTS.
 *
 * @param {string} urlString - The URL to validate.
 * @returns {string} The validated, canonical URL string.
 * @throws {Error} If the URL violates any rule.
 */
function validateURL(urlString) {
    let parsed;
    try {
        parsed = new URL(urlString);
    } catch (e) {
        throw new Error(`Malformed URL: ${urlString}`);
    }

    // Rule 1 -- HTTPS only
    if (parsed.protocol !== 'https:') {
        throw new Error('Only HTTPS URLs are allowed');
    }

    // Rule 2 -- block private/loopback/link-local addresses
    // Checked before the whitelist so internal addresses are always denied
    // regardless of what appears in ALLOWED_HOSTS.
    const rawHost = parsed.hostname.toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host === '0.0.0.0' ||
        host === '::' ||
        host === '::1' ||
        host.startsWith('0.') ||
        host.startsWith('127.') ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
        /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
        host.startsWith('169.254.') ||
        (host.includes(':') && (
            host.startsWith('fc') ||
            host.startsWith('fd') ||
            /^fe[89ab]/.test(host) ||
            host.startsWith('::ffff:')
        ))
    ) {
        throw new Error('Internal network access denied');
    }

    // Rule 3 -- host whitelist
    if (!ALLOWED_HOSTS.includes(parsed.hostname)) {
        throw new Error(`Host not allowed: ${parsed.hostname}`);
    }

    return parsed.href;
}

// Default configuration
const DEFAULT_CONFIG = {
    // API endpoints
    apis: {
        googleBooks: 'https://www.googleapis.com/books/v1/volumes?q={query}',
        openLibrary: 'https://openlibrary.org/api/books?bibkeys=ISBN:{isbn}&format=json&jscmd=data',
        worldcat: 'https://covers.oclc.org/ImageWebSvc/oCoverView.asmx/getCoverView?isbn={isbn}&size=L&format=jpg',
        libraryThing: 'https://covers.librarything.com/devkey/large/isbn/{isbn}'
    },

    // Rate limiting settings
    rateLimit: {
        minInterval: 1000,          // 1 second between requests
        maxConcurrent: 3,           // Maximum concurrent requests
        burstLimit: 10              // Maximum requests in burst window
    },

    // Retry configuration
    retry: {
        maxRetries: 3,
        initialDelay: 1000,         // 1 second initial delay
        backoffMultiplier: 1.5,     // Exponential backoff multiplier
        maxDelay: 30000             // Maximum delay (30 seconds)
    },

    // Matching thresholds for strict mode
    matching: {
        authorThreshold: 0.8,
        titleThreshold: 0.8
    },

    // Cache settings
    cache: {
        enabled: true,
        maxAge: 3600000,            // 1 hour in milliseconds
        maxEntries: 1000
    },

    // Request settings
    request: {
        timeout: 15000,             // 15 seconds
        userAgent: 'Hudson Street Library Cover Acquisition Tool',
        maxRedirects: 5
    }
};

/**
 * String similarity calculation using Levenshtein distance
 */
function calculateSimilarity(str1, str2) {
    const s1 = (str1 || '').toLowerCase().trim();
    const s2 = (str2 || '').toLowerCase().trim();

    if (s1 === s2) return 1.0;
    if (s1.length === 0 || s2.length === 0) return 0.0;

    const matrix = Array(s2.length + 1).fill(null).map(() => Array(s1.length + 1).fill(null));

    for (let i = 0; i <= s1.length; i++) matrix[0][i] = i;
    for (let j = 0; j <= s2.length; j++) matrix[j][0] = j;

    for (let j = 1; j <= s2.length; j++) {
        for (let i = 1; i <= s1.length; i++) {
            const indicator = s1[i - 1] === s2[j - 1] ? 0 : 1;
            matrix[j][i] = Math.min(
                matrix[j][i - 1] + 1,      // deletion
                matrix[j - 1][i] + 1,      // insertion
                matrix[j - 1][i - 1] + indicator // substitution
            );
        }
    }

    const maxLength = Math.max(s1.length, s2.length);
    return 1 - (matrix[s2.length][s1.length] / maxLength);
}

/**
 * Rate limiter class for managing API request frequency
 */
class RateLimiter {
    constructor(config) {
        this.config = config;
        this.requests = [];
        this.activeRequests = 0;
        this.lastRequestTime = 0;
        this._queue = Promise.resolve();
    }

    async waitForSlot() {
        const acquire = async () => {
            // Respect minimum interval between requests
            let now = Date.now();
            const timeSinceLastRequest = now - this.lastRequestTime;
            if (timeSinceLastRequest < this.config.minInterval) {
                const waitTime = this.config.minInterval - timeSinceLastRequest;
                await new Promise(resolve => setTimeout(resolve, waitTime));
            }

            // Check concurrent request limit
            while (this.activeRequests >= this.config.maxConcurrent) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }

            // Recompute timestamp AFTER waking from sleeps
            now = Date.now();

            // Clean old requests from burst window
            const burstWindow = 60000; // 1 minute
            this.requests = this.requests.filter(time => now - time < burstWindow);

            // Check burst limit
            if (this.requests.length >= this.config.burstLimit) {
                const oldestRequest = Math.min(...this.requests);
                const waitTime = burstWindow - (now - oldestRequest);
                if (waitTime > 0) {
                    await new Promise(resolve => setTimeout(resolve, waitTime));
                }
                now = Date.now();
                this.requests = this.requests.filter(time => now - time < burstWindow);
            }

            const sendTime = Date.now();
            this.requests.push(sendTime);
            this.lastRequestTime = sendTime;
            this.activeRequests++;
        };

        const run = this._queue.then(acquire);
        this._queue = run.catch(() => {});
        return run;
    }

    releaseSlot() {
        this.activeRequests = Math.max(0, this.activeRequests - 1);
    }
}

/**
 * Cache implementation for API responses
 */
class APICache {
    constructor(config) {
        this.config = config;
        this.cache = new Map();
        this.enabled = config.enabled;
    }

    get(key) {
        if (!this.enabled) return null;

        const entry = this.cache.get(key);
        if (!entry) return null;

        // Check if entry has expired
        if (Date.now() - entry.timestamp > this.config.maxAge) {
            this.cache.delete(key);
            return null;
        }

        return entry.data;
    }

    set(key, data) {
        if (!this.enabled) return;

        // Remove oldest entries if cache is full
        if (this.cache.size >= this.config.maxEntries) {
            const oldestKey = this.cache.keys().next().value;
            this.cache.delete(oldestKey);
        }

        this.cache.set(key, {
            data,
            timestamp: Date.now()
        });
    }

    clear() {
        this.cache.clear();
    }

    getStats() {
        return {
            size: this.cache.size,
            maxEntries: this.config.maxEntries,
            enabled: this.enabled
        };
    }
}

/**
 * Deep merge two objects (guards against prototype pollution)
 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMerge(target, source) {
    const result = { ...target };
    if (!source || typeof source !== 'object') return result;
    for (const key of Object.keys(source)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
            const base = result[key] && typeof result[key] === 'object' && !Array.isArray(result[key]) ? result[key] : {};
            result[key] = deepMerge(base, source[key]);
        } else {
            result[key] = source[key];
        }
    }
    return result;
}

/**
 * Main BookAPIClient class
 */
class BookAPIClient {
    constructor(config = {}) {
        this.config = deepMerge(DEFAULT_CONFIG, config);
        this.rateLimiter = new RateLimiter(this.config.rateLimit);
        this.cache = new APICache(this.config.cache);
        this.stats = {
            requests: 0,
            cacheHits: 0,
            errors: 0,
            downloads: 0
        };
    }

    /**
     * Redact configured API keys and sensitive query parameters from strings before logging.
     */
    _redactSecrets(value) {
        let out = String(value ?? '');
        const secrets = [
            process.env.GOOGLE_BOOKS_API_KEY,
            process.env.LIBRARY_THING_API_KEY
        ].filter(s => s && s !== 'devkey');

        for (const secret of secrets) {
            out = out.split(secret).join('[REDACTED]');
            const encoded = encodeURIComponent(secret);
            if (encoded !== secret) {
                out = out.split(encoded).join('[REDACTED]');
            }
        }

        out = out.replace(/([?&](?:key|api_key|token|secret)=)[^&\s]+/gi, '$1[REDACTED]');
        return out;
    }

    /**
     * Normalize and validate ISBN-10 (including X/x check digit) or ISBN-13.
     */
    _normalizeIsbn(isbn) {
        if (!isbn) return '';
        const cleaned = String(isbn).replace(/[-\s]/g, '');
        return /^(?:\d{9}[\dXx]|\d{13})$/.test(cleaned) ? cleaned.toUpperCase() : '';
    }

    /**
     * Make HTTP request with retry logic and rate limiting
     */
    async makeRequest(url, options = {}) {
        // Validate URL against SSRF policy before any network I/O
        url = validateURL(url);

        // Merge options with defaults, ensuring userAgent is properly set
        const config = {
            userAgent: this.config.request.userAgent,
            timeout: this.config.request.timeout,
            ...options
        };
        let lastError;

        for (let attempt = 1; attempt <= this.config.retry.maxRetries; attempt++) {
            try {
                await this.rateLimiter.waitForSlot();

                const result = await this._httpRequest(url, config);
                this.rateLimiter.releaseSlot();
                this.stats.requests++;

                return result;

            } catch (error) {
                this.rateLimiter.releaseSlot();
                lastError = error;

                // Don't retry on certain errors
                if (error.code === 404 || error.code === 401 || error.code === 403) {
                    break;
                }

                if (attempt < this.config.retry.maxRetries) {
                    const delay = Math.min(
                        this.config.retry.initialDelay * Math.pow(this.config.retry.backoffMultiplier, attempt - 1),
                        this.config.retry.maxDelay
                    );

                    console.log(`  Request attempt ${attempt}/${this.config.retry.maxRetries} failed: ${this._redactSecrets(error.message)}`);
                    console.log(`  Retrying in ${delay}ms...`);

                    await new Promise(resolve => setTimeout(resolve, delay));
                }
            }
        }

        this.stats.errors++;
        throw new Error(`Request failed after ${this.config.retry.maxRetries} attempts: ${this._redactSecrets(lastError.message)}`);
    }

    /**
     * Internal HTTP request implementation
     *
     * Security controls:
     *  - Connection timeout: kills the socket if the server doesn't respond
     *    within the configured window (default 15 s).
     *  - Read-stall timeout: destroys the request if no data arrives for 10 s
     *    after the connection is established. Prevents slow-loris style resource
     *    exhaustion.
     *  - Response size cap: rejects responses larger than 10 MB to prevent
     *    memory exhaustion from oversized payloads.
     *
     * OWASP ref: A05:2021 - Security Misconfiguration (resource limits)
     */
    _httpRequest(url, options = {}) {
        return new Promise((resolve, reject) => {
            const timeout = options.timeout || this.config.request.timeout;
            const READ_STALL_MS = 10000;   // 10 s with no data = stall
            const MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB

            let settled = false;
            let connectionTimer;
            let readStallTimer;

            function settle(fn, value) {
                if (settled) return;
                settled = true;
                clearTimeout(connectionTimer);
                clearInterval(readStallTimer);
                fn(value);
            }

            const requestOptions = {
                method: options.method || 'GET',
                headers: {
                    'User-Agent': options.userAgent || this.config.request.userAgent,
                    'Accept': 'application/json'
                }
                // NOTE: we manage timeouts ourselves instead of passing
                // `timeout` to https.request, which only covers the socket idle
                // timeout and does not protect against slow reads.
            };

            const req = https.request(url, requestOptions, (res) => {
                // Connection established -- cancel the connection timer.
                clearTimeout(connectionTimer);

                let data = '';
                let bytesReceived = 0;
                let lastDataTime = Date.now();

                // Read-stall monitor: check every second whether data is still
                // arriving. If the gap exceeds READ_STALL_MS, kill the request.
                readStallTimer = setInterval(() => {
                    if (Date.now() - lastDataTime > READ_STALL_MS) {
                        req.destroy();
                        settle(reject, new Error('Read timeout - no data received for 10s'));
                    }
                }, 1000);

                res.on('data', chunk => {
                    bytesReceived += Buffer.byteLength(chunk);
                    data += chunk;
                    lastDataTime = Date.now();

                    // Response size guard
                    if (bytesReceived > MAX_RESPONSE_BYTES) {
                        req.destroy();
                        settle(reject, new Error('Response too large (>10 MB)'));
                    }
                });

                res.on('end', () => {
                    if (res.statusCode === 200) {
                        try {
                            const parsed = data.trim() ? JSON.parse(data) : data;
                            settle(resolve, parsed);
                        } catch (e) {
                            settle(resolve, data);
                        }
                    } else if (res.statusCode === 429) {
                        settle(reject, new Error('Rate limited (HTTP 429)'));
                    } else {
                        const err = new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`);
                        err.code = res.statusCode;
                        settle(reject, err);
                    }
                });

                res.on('error', (err) => {
                    settle(reject, err);
                });
            });

            // Connection timeout: fires if the server never responds.
            connectionTimer = setTimeout(() => {
                req.destroy();
                settle(reject, new Error('Connection timeout'));
            }, timeout);

            req.on('error', (err) => {
                settle(reject, err);
            });

            req.end();
        });
    }

    /**
     * Search for book cover using Google Books API
     */
    async searchGoogleBooks(book, options = {}) {
        const cleanIsbn = this._normalizeIsbn(book.isbn);
        const cacheKey = `google_${cleanIsbn || book.title}_${book.author}`;
        const cached = this.cache.get(cacheKey);

        if (cached) {
            this.stats.cacheHits++;
            return cached;
        }

        try {
            // Build search query
            let query;
            if (cleanIsbn) {
                query = `isbn:${cleanIsbn}`;
            } else {
                const parts = [];
                if (book.author) parts.push(`"${book.author}"`);
                if (book.title) parts.push(`"${book.title}"`);
                query = parts.join(' ');
            }

            if (!query) {
                throw new Error('No valid search parameters provided');
            }

            let url = this.config.apis.googleBooks.replace('{query}', encodeURIComponent(query));
            const googleApiKey = process.env.GOOGLE_BOOKS_API_KEY;
            if (googleApiKey) {
                url += `&key=${encodeURIComponent(googleApiKey)}`;
            }
            const data = await this.makeRequest(url);

            if (!data.items || data.items.length === 0) {
                const result = { found: false, source: 'Google Books', reason: 'No results found' };
                this.cache.set(cacheKey, result);
                return result;
            }

            // Process results based on strict mode
            let selectedItem = null;

            if (options.strict) {
                // In strict mode, verify author and title matches
                for (const item of data.items) {
                    const volumeInfo = item.volumeInfo;
                    if (!volumeInfo || !volumeInfo.imageLinks) continue;

                    // Check author match
                    const apiAuthors = volumeInfo.authors || [];
                    let authorMatch = false;
                    for (const apiAuthor of apiAuthors) {
                        if (calculateSimilarity(apiAuthor, book.author) >= this.config.matching.authorThreshold) {
                            authorMatch = true;
                            break;
                        }
                    }

                    // Check title match
                    const titleMatch = calculateSimilarity(volumeInfo.title, book.title) >= this.config.matching.titleThreshold;

                    if (authorMatch && titleMatch) {
                        selectedItem = item;
                        console.log(`  ✓ Strict match found: "${volumeInfo.title}" by ${apiAuthors.join(', ')}`);
                        break;
                    }
                }

                if (!selectedItem) {
                    console.log(`  ✗ No strict match found in ${data.items.length} results`);
                    const result = { found: false, source: 'Google Books', reason: 'No strict matches found' };
                    this.cache.set(cacheKey, result);
                    return result;
                }
            } else {
                // Non-strict mode: take first result with image
                selectedItem = data.items.find(item => item.volumeInfo && item.volumeInfo.imageLinks);

                if (!selectedItem) {
                    const result = { found: false, source: 'Google Books', reason: 'No results with images' };
                    this.cache.set(cacheKey, result);
                    return result;
                }
            }

            // Extract image URL
            const links = selectedItem.volumeInfo.imageLinks;
            let imageUrl = links.extraLarge || links.large || links.medium || links.thumbnail || links.smallThumbnail;

            if (imageUrl && imageUrl.startsWith('http://')) {
                imageUrl = imageUrl.replace('http://', 'https://');
            }

            const result = {
                found: true,
                source: 'Google Books',
                imageUrl,
                metadata: {
                    title: selectedItem.volumeInfo.title,
                    authors: selectedItem.volumeInfo.authors,
                    publisher: selectedItem.volumeInfo.publisher,
                    publishedDate: selectedItem.volumeInfo.publishedDate,
                    description: selectedItem.volumeInfo.description,
                    pageCount: selectedItem.volumeInfo.pageCount,
                    categories: selectedItem.volumeInfo.categories
                }
            };

            this.cache.set(cacheKey, result);
            return result;

        } catch (error) {
            const safeMessage = this._redactSecrets(error.message);
            console.log(`  Google Books API error: ${safeMessage}`);
            return { found: false, source: 'Google Books', error: safeMessage };
        }
    }

    /**
     * Search for book cover using Open Library API
     */
    async searchOpenLibrary(book) {
        const cleanIsbn = this._normalizeIsbn(book.isbn);
        if (!cleanIsbn) {
            return { found: false, source: 'Open Library', reason: 'No valid ISBN provided' };
        }

        const cacheKey = `openlibrary_${cleanIsbn}`;
        const cached = this.cache.get(cacheKey);

        if (cached) {
            this.stats.cacheHits++;
            return cached;
        }

        try {
            const url = this.config.apis.openLibrary.replace('{isbn}', cleanIsbn);
            const data = await this.makeRequest(url);

            const bookKey = `ISBN:${cleanIsbn}`;
            if (data[bookKey] && data[bookKey].cover) {
                const cover = data[bookKey].cover;
                const imageUrl = cover.large || cover.medium || cover.small;

                if (imageUrl) {
                    const result = {
                        found: true,
                        source: 'Open Library',
                        imageUrl,
                        metadata: {
                            title: data[bookKey].title,
                            authors: data[bookKey].authors ? data[bookKey].authors.map(a => a.name) : [],
                            publishers: data[bookKey].publishers ? data[bookKey].publishers.map(p => p.name) : [],
                            publishDate: data[bookKey].publish_date,
                            subjects: data[bookKey].subjects ? data[bookKey].subjects.map(s => s.name) : []
                        }
                    };

                    this.cache.set(cacheKey, result);
                    return result;
                }
            }

            const result = { found: false, source: 'Open Library', reason: 'No cover image available' };
            this.cache.set(cacheKey, result);
            return result;

        } catch (error) {
            console.log(`  Open Library API error: ${this._redactSecrets(error.message)}`);
            return { found: false, source: 'Open Library', error: this._redactSecrets(error.message) };
        }
    }

    /**
     * Search for book cover using WorldCat API
     */
    async searchWorldCat(book) {
        const cleanIsbn = this._normalizeIsbn(book.isbn);
        if (!cleanIsbn) {
            return { found: false, source: 'WorldCat', reason: 'No valid ISBN provided' };
        }

        const cacheKey = `worldcat_${cleanIsbn}`;
        const cached = this.cache.get(cacheKey);

        if (cached) {
            this.stats.cacheHits++;
            return cached;
        }

        try {
            const url = this.config.apis.worldcat.replace('{isbn}', cleanIsbn);

            // For WorldCat, we need to check if the image exists by making a HEAD request
            await this.makeRequest(url, { method: 'HEAD' });

            const result = {
                found: true,
                source: 'WorldCat',
                imageUrl: url,
                metadata: {
                    isbn: cleanIsbn
                }
            };

            this.cache.set(cacheKey, result);
            return result;

        } catch (error) {
            console.log(`  WorldCat API error: ${this._redactSecrets(error.message)}`);
            return { found: false, source: 'WorldCat', error: this._redactSecrets(error.message) };
        }
    }

    /**
     * Search for book cover using LibraryThing API
     */
    async searchLibraryThing(book) {
        const cleanIsbn = this._normalizeIsbn(book.isbn);
        if (!cleanIsbn) {
            return { found: false, source: 'LibraryThing', reason: 'No valid ISBN provided' };
        }

        const cacheKey = `librarything_${cleanIsbn}`;
        const cached = this.cache.get(cacheKey);

        if (cached) {
            this.stats.cacheHits++;
            return cached;
        }

        try {
            // Get API key from environment or use 'devkey' for free tier
            const apiKey = process.env.LIBRARY_THING_API_KEY || 'devkey';

            const coverUrl = this.config.apis.libraryThing
                .replace('devkey', apiKey)
                .replace('{isbn}', cleanIsbn);

            // LibraryThing covers are direct image URLs, test with HEAD request
            await this._testImageUrl(coverUrl);

            const result = {
                found: true,
                source: 'LibraryThing',
                imageUrl: coverUrl,
                metadata: {
                    isbn: cleanIsbn
                }
            };

            this.cache.set(cacheKey, result);
            return result;

        } catch (error) {
            const safeMessage = this._redactSecrets(error.message);
            console.log(`  LibraryThing cover API error: ${safeMessage}`);
            return {
                found: false,
                source: 'LibraryThing',
                reason: safeMessage
            };
        }
    }

    /**
     * Test if an image URL is accessible
     */
    async _testImageUrl(url) {
        url = validateURL(url);
        return new Promise((resolve, reject) => {
            const requestOptions = {
                method: 'HEAD',
                headers: {
                    'User-Agent': this.config.request.userAgent,
                },
                timeout: this.config.request.timeout
            };

            const req = https.request(url, requestOptions, (res) => {
                if (res.statusCode === 200 || res.statusCode === 302) {
                    resolve();
                } else {
                    reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
                }
            });

            req.on('error', reject);
            req.on('timeout', () => {
                req.destroy();
                reject(new Error('Request timeout'));
            });

            req.end();
        });
    }

    /**
     * Search all APIs for book cover in priority order
     */
    async findBookCover(book, options = {}) {
        const searchOptions = {
            strict: options.strict || false,
            skipExisting: options.skipExisting !== false,
            apis: options.apis || ['googleBooks', 'libraryThing', 'openLibrary', 'worldCat']
        };

        console.log(`🔍 Searching for book cover: "${book.title}" by ${book.author}`);

        // Check if image already exists
        if (searchOptions.skipExisting && options.outputDir) {
            const existsCheck = checkImageExists(book, options.outputDir, { fuzzyMatch: true });
            if (existsCheck.exists) {
                console.log(`  ✓ Image already exists: ${existsCheck.filename}`);
                return {
                    found: true,
                    source: 'Local Cache',
                    localPath: existsCheck.path,
                    skipped: true
                };
            }
        }

        // Try each API in order
        const apiMethods = {
            googleBooks: () => this.searchGoogleBooks(book, searchOptions),
            libraryThing: () => this.searchLibraryThing(book),
            openLibrary: () => this.searchOpenLibrary(book),
            worldCat: () => this.searchWorldCat(book)
        };

        for (const apiName of searchOptions.apis) {
            if (!apiMethods[apiName]) {
                console.log(`  ⚠️  Unknown API: ${apiName}`);
                continue;
            }

            console.log(`  🌐 Trying ${apiName}...`);

            try {
                const result = await apiMethods[apiName]();

                if (result.found && result.imageUrl) {
                    console.log(`  ✅ Found image via ${result.source}`);
                    return result;
                }

                console.log(`  ❌ ${result.reason || result.error || 'No image found'}`);

            } catch (error) {
                console.log(`  ❌ ${apiName} failed: ${error.message}`);
            }
        }

        console.log(`  ❌ No cover found after trying ${searchOptions.apis.length} APIs`);
        return {
            found: false,
            source: 'All APIs',
            reason: 'No cover found in any API'
        };
    }

    /**
     * Download image from URL to local file
     */
    async downloadImage(imageUrl, book, options = {}) {
        const outputDir = options.outputDir || './images';
        const filename = options.filename || generateStandardFilename(book);
        const filepath = path.join(outputDir, filename);

        // Ensure output directory exists
        if (!fs.existsSync(outputDir)) {
            fs.mkdirSync(outputDir, { recursive: true });
        }

        // Check if file already exists
        if (fs.existsSync(filepath) && !options.overwrite) {
            console.log(`  ⚠️  File already exists: ${filename}`);
            return filepath;
        }

        const safeUrlForLog = this._redactSecrets(imageUrl);

        if (options.dryRun) {
            console.log(`  [DRY RUN] Would download: ${safeUrlForLog} -> ${filename}`);
            return filepath;
        }

        console.log(`  📥 Downloading: ${safeUrlForLog}`);

        try {
            await this._downloadFile(imageUrl, filepath);

            // Validate downloaded image
            const validation = await validateImage(filepath);
            if (!validation.valid) {
                fs.unlinkSync(filepath);
                throw new Error(`Invalid image: ${validation.errors.join(', ')}`);
            }

            if (validation.warnings.length > 0) {
                console.log(`  ⚠️  Image warnings: ${validation.warnings.join(', ')}`);
            }

            this.stats.downloads++;
            console.log(`  ✅ Downloaded and validated: ${filename}`);
            return filepath;

        } catch (error) {
            if (fs.existsSync(filepath)) {
                fs.unlinkSync(filepath);
            }
            throw new Error(`Download failed: ${this._redactSecrets(error.message)}`);
        }
    }

    /**
     * Internal file download implementation
     *
     * Security controls:
     *  - URL validation: the target URL is checked against the SSRF whitelist
     *    before any network I/O occurs.
     *  - Redirect handling: HTTP 3xx redirects are validated against the same
     *    whitelist. If the redirect target is not on an allowed host the
     *    download is aborted. A maximum of maxRedirects hops (default 5) is
     *    enforced to prevent redirect loops.
     *  - Timeouts and size cap: connection timeout, 10s read-stall timeout, and
     *    40 MB download limit prevent hung sockets and disk exhaustion.
     *  - Atomic writes: stream only created on HTTP 200, written to a temp file
     *    and renamed atomically after min-size verification.
     *
     * OWASP ref: A10:2021 - Server-Side Request Forgery (SSRF)
     */
    _downloadFile(url, filepath, _redirectCount) {
        const redirectCount = _redirectCount || 0;
        const maxRedirects = this.config.request.maxRedirects || 5;
        const timeout = this.config.request.timeout || 15000;
        const READ_STALL_MS = 10000;
        const MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024; // 40 MB

        return new Promise((resolve, reject) => {
            // --- SSRF gate ---
            try {
                url = validateURL(url);
            } catch (err) {
                return reject(new Error(`SSRF blocked: ${err.message}`));
            }

            let settled = false;
            let connectionTimer;
            let readStallTimer;
            let tmpPath = null;
            let fileStream = null;

            const cleanupTmp = () => {
                if (tmpPath) {
                    try {
                        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
                    } catch { /* ignore */ }
                }
            };

            const settle = (fn, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(connectionTimer);
                clearInterval(readStallTimer);
                if (fn === reject) {
                    if (fileStream) {
                        try { fileStream.destroy(); } catch { /* ignore */ }
                    }
                    cleanupTmp();
                }
                fn(value);
            };

            const options = {
                headers: {
                    'User-Agent': this.config.request.userAgent
                }
            };

            const req = https.get(url, options, (response) => {
                clearTimeout(connectionTimer);

                // --- Redirect handling (no file created yet) ---
                if (response.statusCode >= 300 && response.statusCode < 400) {
                    response.resume();
                    const redirectURL = response.headers.location;

                    if (!redirectURL) {
                        return settle(reject, new Error(`Redirect with no Location header (HTTP ${response.statusCode})`));
                    }

                    if (redirectCount >= maxRedirects) {
                        return settle(reject, new Error(`Too many redirects (>${maxRedirects})`));
                    }

                    // Validate the redirect target against the same whitelist.
                    // Resolve relative redirects against the original URL.
                    let absoluteRedirect;
                    try {
                        absoluteRedirect = new URL(redirectURL, url).href;
                        validateURL(absoluteRedirect);
                    } catch (err) {
                        return settle(reject, new Error(`Unsafe redirect blocked: ${err.message}`));
                    }

                    // Follow the redirect recursively.
                    clearTimeout(connectionTimer);
                    clearInterval(readStallTimer);
                    settled = true;
                    return this._downloadFile(absoluteRedirect, filepath, redirectCount + 1)
                        .then(resolve, reject);
                }

                if (response.statusCode !== 200) {
                    response.resume();
                    return settle(reject, new Error(`HTTP ${response.statusCode}`));
                }

                // Only open the temp WriteStream once HTTP 200 is confirmed
                tmpPath = `${filepath}.tmp-${process.pid}-${Date.now()}`;
                fileStream = fs.createWriteStream(tmpPath);

                let bytesReceived = 0;
                let lastDataTime = Date.now();

                readStallTimer = setInterval(() => {
                    if (Date.now() - lastDataTime > READ_STALL_MS) {
                        req.destroy();
                        response.destroy();
                        settle(reject, new Error('Read timeout - no data received for 10s'));
                    }
                }, 1000);

                response.on('data', (chunk) => {
                    bytesReceived += Buffer.byteLength(chunk);
                    lastDataTime = Date.now();
                    if (bytesReceived > MAX_DOWNLOAD_BYTES) {
                        req.destroy();
                        response.destroy();
                        settle(reject, new Error('Download too large (>40 MB)'));
                    }
                });

                response.on('error', (err) => {
                    settle(reject, err);
                });

                fileStream.on('error', (err) => {
                    req.destroy();
                    settle(reject, err);
                });

                fileStream.on('finish', () => {
                    if (settled) return;
                    fileStream.close((closeErr) => {
                        if (closeErr) {
                            return settle(reject, closeErr);
                        }
                        try {
                            // Verify minimum file size before atomic rename
                            const stats = fs.statSync(tmpPath);
                            if (stats.size < IMAGE_CONFIG.validation.minSize) {
                                return settle(
                                    reject,
                                    new Error(`Image too small (${stats.size} bytes < ${IMAGE_CONFIG.validation.minSize} bytes)`)
                                );
                            }
                            fs.renameSync(tmpPath, filepath);
                            tmpPath = null; // Moved into place; don't unlink
                            settle(resolve);
                        } catch (err) {
                            settle(reject, err);
                        }
                    });
                });

                response.pipe(fileStream);
            });

            connectionTimer = setTimeout(() => {
                req.destroy();
                settle(reject, new Error('Connection timeout'));
            }, timeout);

            req.on('error', (err) => {
                settle(reject, err);
            });
        });
    }

    /**
     * Get client statistics
     */
    getStats() {
        return {
            ...this.stats,
            cache: this.cache.getStats(),
            rateLimit: {
                activeRequests: this.rateLimiter.activeRequests,
                requestsInWindow: this.rateLimiter.requests.length
            }
        };
    }

    /**
     * Clear cache and reset statistics
     */
    reset() {
        this.cache.clear();
        this.stats = {
            requests: 0,
            cacheHits: 0,
            errors: 0,
            downloads: 0
        };
    }
}

// Export the main class and utility functions
module.exports = {
    BookAPIClient,
    calculateSimilarity,
    validateURL,
    ALLOWED_HOSTS,
    DEFAULT_CONFIG
};