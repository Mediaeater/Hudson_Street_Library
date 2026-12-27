/**
 * Book Research Client
 *
 * Comprehensive web scraping client for book metadata research.
 * Implements best practices: rate limiting, retry logic, caching, robots.txt compliance.
 *
 * Based on research from:
 * - https://github.com/JustinBeckwith/retry-axios
 * - https://github.com/shaunpersad/throttled-queue
 * - https://www.loc.gov/apis/additional-apis/search-retrieval-via-url/
 */

const axios = require('axios');
const NodeCache = require('node-cache');
const { XMLParser } = require('fast-xml-parser');
const fs = require('fs');
const path = require('path');

/**
 * Validate outbound research URLs against SSRF (HTTPS only, no private/loopback/metadata IPs).
 * @param {string} urlString
 * @returns {string}
 */
function validateResearchURL(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch (_) {
    throw new Error(`Malformed URL: ${urlString}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS URLs are allowed');
  }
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
  return parsed.href;
}

function sanitizeISBN(isbn) {
  return String(isbn || '').replace(/[^0-9Xx]/g, '');
}

function escapeCQL(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Rate limiting: simple queue with delay
class RequestQueue {
  constructor(requestsPerSecond = 2) {
    this.queue = [];
    this.processing = false;
    this.delayMs = 1000 / requestsPerSecond;
  }

  async enqueue(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      if (!this.processing) {
        this.process();
      }
    });
  }

  async process() {
    if (this.queue.length === 0) {
      this.processing = false;
      return;
    }

    this.processing = true;
    const { fn, resolve, reject } = this.queue.shift();

    try {
      const result = await fn();
      resolve(result);
    } catch (error) {
      reject(error);
    }

    // Wait before processing next request
    setTimeout(() => this.process(), this.delayMs);
  }
}

// Exponential backoff with jitter
function calculateRetryDelay(retryCount, baseDelay = 1000) {
  const exponentialDelay = Math.pow(2, retryCount) * baseDelay;
  const jitter = Math.random() * 0.3 * exponentialDelay;
  return exponentialDelay + jitter;
}

class BookResearchClient {
  constructor(options = {}) {
    // Cache with 24-hour TTL (default checkperiod: 0 so CLI scripts exit cleanly)
    this.cache = new NodeCache({
      stdTTL: options.cacheTTL || 86400,
      checkperiod: options.checkperiod ?? 0,
      maxKeys: options.maxKeys || 1000
    });

    // Rate limiter: 2 requests per second default
    this.requestQueue = new RequestQueue(options.requestsPerSecond || 2);

    // HTTP client configuration
    this.client = axios.create({
      timeout: options.timeout || 15000,
      maxContentLength: options.maxContentLength || 10 * 1024 * 1024,
      maxBodyLength: options.maxBodyLength || 10 * 1024 * 1024,
      maxRedirects: 5,
      beforeRedirect: (options) => {
        const proto = options.protocol || 'https:';
        const hostname = options.hostname || options.host || '';
        const port = options.port ? `:${options.port}` : '';
        const pathPart = options.path || '/';
        validateResearchURL(`${proto}//${hostname}${port}${pathPart}`);
      },
      headers: {
        'User-Agent': options.userAgent ||
          'HudsonStreetLibraryBot/1.0 (+https://hudsonstreetlibrary.com; info@hudsonstreetlibrary.com)'
      }
    });

    this.maxRetries = options.maxRetries || 3;
    this.xmlParser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_'
    });
  }

  /**
   * Release cache timers/resources cleanly when finished.
   */
  close() {
    if (this.cache) {
      this.cache.close();
    }
  }

  /**
   * Make HTTP request with retry logic and rate limiting
   */
  async fetch(url, options = {}) {
    url = validateResearchURL(url);
    const cacheKey = `fetch:${url}`;

    // Check cache first
    if (options.useCache !== false) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        console.log(`  [cache hit] ${url}`);
        return cached;
      }
    }

    // Queue request with rate limiting
    return this.requestQueue.enqueue(async () => {
      let lastError;

      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        try {
          console.log(`  [fetching] ${url}${attempt > 0 ? ` (retry ${attempt})` : ''}`);

          const response = await this.client.get(url, options);

          // Cache successful response
          if (options.useCache !== false) {
            this.cache.set(cacheKey, response.data);
          }

          return response.data;
        } catch (error) {
          lastError = error;

          // Don't retry client errors (except 429 rate limit)
          if (error.response?.status >= 400 && error.response?.status < 500) {
            if (error.response.status === 429) {
              console.log(`  [rate limited] waiting before retry...`);
            } else {
              throw error; // Don't retry other 4xx errors
            }
          }

          // Don't retry on last attempt
          if (attempt === this.maxRetries) {
            break;
          }

          // Calculate delay with exponential backoff + jitter
          const delay = calculateRetryDelay(attempt);
          console.log(`  [retry delay] ${Math.round(delay)}ms`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }

      throw lastError;
    });
  }

  /**
   * Search Library of Congress SRU API
   * Endpoint: https://lx2.loc.gov/sru/lcdb
   */
  async searchLOC(query) {
    const searchUrl = `https://lx2.loc.gov/sru/lcdb?query=${encodeURIComponent(query)}&version=1.1&operation=searchRetrieve&recordSchema=mods`;

    try {
      const xmlData = await this.fetch(searchUrl);
      const parsed = this.xmlParser.parse(xmlData);

      // Extract MODS records from SRU response
      const records = parsed?.['srw:searchRetrieveResponse']?.['srw:records']?.['srw:record'];

      if (!records) {
        return { found: false, source: 'loc.gov' };
      }

      const recordArray = Array.isArray(records) ? records : [records];

      return {
        found: true,
        source: 'loc.gov',
        count: recordArray.length,
        records: recordArray.map(r => r['srw:recordData'])
      };
    } catch (error) {
      console.log(`  ⚠️  LOC search failed: ${error.message}`);
      return { found: false, source: 'loc.gov', error: error.message };
    }
  }

  /**
   * Search LOC by ISBN
   */
  async searchLOCByISBN(isbn) {
    const cleanISBN = sanitizeISBN(isbn).toUpperCase();
    const query = `(srw.bn="${cleanISBN}")`;
    return this.searchLOC(query);
  }

  /**
   * Search LOC by title and author
   */
  async searchLOCByTitle(title, author = '') {
    let query = `(dc.title="${escapeCQL(title)}")`;
    if (author) {
      query = `${query} AND (dc.creator="${escapeCQL(author)}")`;
    }
    return this.searchLOC(query);
  }

  /**
   * Search WorldCat (public search, no API key)
   * Note: For production, get OCLC WSkey for official API access
   */
  async searchWorldCat(isbn) {
    const cleanISBN = sanitizeISBN(isbn).toUpperCase();
    const searchUrl = `https://www.worldcat.org/isbn/${cleanISBN}`;

    try {
      const html = await this.fetch(searchUrl);

      // Basic scraping - in production, use official API
      return {
        found: html.includes('WorldCat'),
        source: 'worldcat.org',
        url: searchUrl,
        note: 'HTML scraping - recommend OCLC API key for production'
      };
    } catch (error) {
      console.log(`  ⚠️  WorldCat search failed: ${error.message}`);
      return { found: false, source: 'worldcat.org', error: error.message };
    }
  }

  /**
   * Search Google Books API by ISBN
   */
  async searchGoogleBooks(isbn) {
    const cleanISBN = sanitizeISBN(isbn).toUpperCase();
    const apiUrl = `https://www.googleapis.com/books/v1/volumes?q=isbn:${encodeURIComponent(cleanISBN)}`;

    try {
      const data = await this.fetch(apiUrl);

      if (!data.items || data.items.length === 0) {
        return { found: false, source: 'google_books' };
      }

      const book = data.items[0].volumeInfo;

      return {
        found: true,
        source: 'google_books',
        metadata: {
          title: book.title,
          subtitle: book.subtitle,
          authors: book.authors,
          publisher: book.publisher,
          publishedDate: book.publishedDate,
          description: book.description,
          pageCount: book.pageCount,
          categories: book.categories,
          imageLinks: book.imageLinks,
          language: book.language,
          isbn: cleanISBN
        }
      };
    } catch (error) {
      console.log(`  ⚠️  Google Books search failed: ${error.message}`);
      return { found: false, source: 'google_books', error: error.message };
    }
  }

  /**
   * Search Google Books API by title and optional author
   */
  async searchGoogleBooksByTitle(title, author = '') {
    const cleanTitle = String(title || '').trim();
    const cleanAuthor = String(author || '').trim();
    if (!cleanTitle && !cleanAuthor) {
      return { found: false, source: 'google_books', error: 'No title or author provided' };
    }

    const parts = [];
    if (cleanTitle) parts.push(`intitle:"${cleanTitle}"`);
    if (cleanAuthor) parts.push(`inauthor:"${cleanAuthor}"`);
    const apiUrl = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(parts.join(' '))}`;

    try {
      const data = await this.fetch(apiUrl);

      if (!data.items || data.items.length === 0) {
        return { found: false, source: 'google_books' };
      }

      const book = data.items[0].volumeInfo;
      const identifiers = Array.isArray(book.industryIdentifiers) ? book.industryIdentifiers : [];
      const isbn13 = identifiers.find(id => id.type === 'ISBN_13')?.identifier;
      const isbn10 = identifiers.find(id => id.type === 'ISBN_10')?.identifier;

      return {
        found: true,
        source: 'google_books',
        metadata: {
          title: book.title,
          subtitle: book.subtitle,
          authors: book.authors,
          publisher: book.publisher,
          publishedDate: book.publishedDate,
          description: book.description,
          pageCount: book.pageCount,
          categories: book.categories,
          imageLinks: book.imageLinks,
          language: book.language,
          isbn: isbn13 || isbn10 || undefined
        }
      };
    } catch (error) {
      console.log(`  ⚠️  Google Books title search failed: ${error.message}`);
      return { found: false, source: 'google_books', error: error.message };
    }
  }

  /**
   * Search Open Library API
   */
  async searchOpenLibrary(isbn) {
    const cleanISBN = sanitizeISBN(isbn);
    const apiUrl = `https://openlibrary.org/api/books?bibkeys=ISBN:${encodeURIComponent(cleanISBN)}&format=json&jscmd=data`;

    try {
      const data = await this.fetch(apiUrl);
      const bookKey = `ISBN:${cleanISBN}`;

      if (!data[bookKey]) {
        return { found: false, source: 'open_library' };
      }

      const book = data[bookKey];

      return {
        found: true,
        source: 'open_library',
        metadata: {
          title: book.title,
          subtitle: book.subtitle,
          authors: book.authors?.map(a => a.name),
          publishers: book.publishers?.map(p => p.name),
          publishDate: book.publish_date,
          numberOfPages: book.number_of_pages,
          subjects: book.subjects?.map(s => s.name),
          cover: book.cover,
          url: book.url
        }
      };
    } catch (error) {
      console.log(`  ⚠️  Open Library search failed: ${error.message}`);
      return { found: false, source: 'open_library', error: error.message };
    }
  }

  /**
   * Search art book distributor sites
   */
  async searchDistributor(distributorName, searchUrl) {
    try {
      const html = await this.fetch(searchUrl);

      // Check if page exists and isn't a "not found" page
      const isFound = !html.includes('No results') &&
                      !html.includes('not found') &&
                      !html.includes('404');

      return {
        found: isFound,
        source: distributorName,
        url: searchUrl,
        available: isFound // Basic availability check
      };
    } catch (error) {
      if (error.response?.status === 404) {
        return {
          found: false,
          source: distributorName,
          url: searchUrl,
          available: false
        };
      }

      console.log(`  ⚠️  ${distributorName} search failed: ${error.message}`);
      return {
        found: false,
        source: distributorName,
        error: error.message,
        available: false
      };
    }
  }

  /**
   * Search DAP / Distributed Art Publishers
   */
  async searchDAP(isbn) {
    const cleanISBN = sanitizeISBN(isbn);
    const searchUrl = `https://www.artbook.com/${encodeURIComponent(cleanISBN)}.html`;
    return this.searchDistributor('DAP / artbook.com', searchUrl);
  }

  /**
   * Search Twelvebooks
   */
  async searchTwelvebooks(title, author) {
    const searchQuery = encodeURIComponent(`${title} ${author}`.trim());
    const searchUrl = `https://www.twelvebooks.com/search?q=${searchQuery}`;
    return this.searchDistributor('Twelvebooks', searchUrl);
  }

  /**
   * Search IDEA Books
   */
  async searchIdeaBooks(isbn) {
    const cleanISBN = sanitizeISBN(isbn);
    const searchUrl = `https://www.ideabooks.nl/search?q=${encodeURIComponent(cleanISBN)}`;
    return this.searchDistributor('IDEA Books', searchUrl);
  }

  /**
   * Search Printed Matter
   */
  async searchPrintedMatter(title, author) {
    const searchQuery = encodeURIComponent(`${title} ${author}`.trim());
    const searchUrl = `https://www.printedmatter.org/catalog?search=${searchQuery}`;
    return this.searchDistributor('Printed Matter', searchUrl);
  }

  /**
   * Check robots.txt for a domain (polite scraping)
   */
  async checkRobotsTxt(domain) {
    try {
      const robotsUrl = `https://${domain}/robots.txt`;
      const robotsTxt = await this.fetch(robotsUrl, { useCache: true });

      // Basic parsing - look for Crawl-delay
      const crawlDelayMatch = robotsTxt.match(/Crawl-delay:\s*(\d+)/i);
      const crawlDelay = crawlDelayMatch ? parseInt(crawlDelayMatch[1]) : 1;

      return {
        exists: true,
        crawlDelay,
        content: robotsTxt
      };
    } catch (error) {
      // robots.txt not found - use conservative default
      return {
        exists: false,
        crawlDelay: 2 // Conservative 2-second default
      };
    }
  }

  /**
   * Check whether a Buffer starts with JPEG, PNG, or WebP magic bytes.
   */
  _isSupportedImageBuffer(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    ) {
      return true;
    }
    // WebP: RIFF....WEBP
    if (
      buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) {
      return true;
    }
    return false;
  }

  /**
   * Download image from URL
   */
  async downloadImage(imageUrl, outputPath, options = {}) {
    let tmpPath = null;
    try {
      const validatedUrl = validateResearchURL(imageUrl);
      if (typeof outputPath !== 'string' || !outputPath || outputPath.includes('\0')) {
        throw new Error('Invalid output path');
      }
      const allowedRoot = path.resolve(options.allowedDir || process.cwd());
      const resolvedOutput = path.resolve(allowedRoot, outputPath);
      if (resolvedOutput !== allowedRoot && !resolvedOutput.startsWith(allowedRoot + path.sep)) {
        throw new Error('Path traversal detected in outputPath');
      }

      console.log(`  [downloading] ${validatedUrl}`);

      const response = await this.client.get(validatedUrl, {
        responseType: 'arraybuffer'
      });

      const buffer = Buffer.from(response.data);
      if (!this._isSupportedImageBuffer(buffer)) {
        throw new Error('Downloaded content is not a valid JPEG, PNG, or WebP image');
      }

      // Ensure directory exists
      const dir = path.dirname(resolvedOutput);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      tmpPath = `${resolvedOutput}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, resolvedOutput);
      tmpPath = null;
      console.log(`  ✓ Image saved to ${resolvedOutput}`);

      return { success: true, path: resolvedOutput };
    } catch (error) {
      if (tmpPath) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      console.log(`  ⚠️  Image download failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  /**
   * Comprehensive book search across all sources
   */
  async comprehensiveSearch(bookInfo) {
    const { isbn, title, author, publisher } = bookInfo;

    const results = {
      sources: [],
      metadata: {},
      distributors: [],
      confidence: 'low'
    };

    // Search bibliographic sources in parallel
    console.log('\n🔍 Searching bibliographic sources...');
    const bibSearches = [];

    if (isbn) {
      bibSearches.push(
        this.searchLOCByISBN(isbn).then(r => ({ type: 'loc', data: r })),
        this.searchGoogleBooks(isbn).then(r => ({ type: 'google', data: r })),
        this.searchOpenLibrary(isbn).then(r => ({ type: 'openlibrary', data: r }))
      );
    } else if (title) {
      bibSearches.push(
        this.searchLOCByTitle(title, author).then(r => ({ type: 'loc', data: r })),
        this.searchGoogleBooksByTitle(title, author).then(r => ({ type: 'google', data: r }))
      );
    }

    const bibResults = await Promise.all(bibSearches);

    // Process bibliographic results
    for (const { type, data } of bibResults) {
      if (data.found) {
        results.sources.push(data.source);
        if (data.metadata) {
          Object.assign(results.metadata, data.metadata);
        }
      }
    }

    // Search distributors in parallel
    if (isbn) {
      console.log('\n🔍 Searching art book distributors...');
      const distSearches = [
        this.searchDAP(isbn),
        this.searchIdeaBooks(isbn)
      ];

      if (title && author) {
        distSearches.push(
          this.searchTwelvebooks(title, author),
          this.searchPrintedMatter(title, author)
        );
      }

      const distResults = await Promise.all(distSearches);
      results.distributors = distResults.filter(r => r.found);
    }

    // Calculate confidence
    if (results.sources.length >= 2) {
      results.confidence = 'high';
    } else if (results.sources.length === 1) {
      results.confidence = 'medium';
    }

    return results;
  }
}

module.exports = { BookResearchClient, validateResearchURL, sanitizeISBN, escapeCQL };
