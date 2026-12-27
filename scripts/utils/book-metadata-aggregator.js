/**
 * Book Metadata Aggregator
 *
 * Multi-source intelligent book data gathering system.
 * Priority order:
 *   1. Publisher's website (most accurate, primary source)
 *   2. Library of Congress
 *   3. Internet Archive
 *   4. Google Books API
 *   5. Open Library
 *   6. WorldCat
 *   7. LibraryThing
 *
 * Aggregates and merges data from all sources to create the most
 * comprehensive book record possible.
 */

const https = require('https');
const { BookAPIClient } = require('./book-api-client');
const { validateResearchURL } = require('./book-research-client');

/**
 * High-quality data sources for art and photography books
 */
const DATA_SOURCES = {
  // Publisher websites - highest priority, most accurate
  publishers: {
    priority: 1,
    enabled: true,
    description: 'Publisher website (primary source)'
  },

  // Library of Congress - comprehensive, authoritative
  loc: {
    priority: 2,
    enabled: true,
    baseUrl: 'https://www.loc.gov/books/',
    apiUrl: 'https://www.loc.gov/search/?q={query}&fo=json',
    description: 'Library of Congress'
  },

  // Internet Archive - good for older/rare books
  internetArchive: {
    priority: 3,
    enabled: true,
    apiUrl: 'https://archive.org/advancedsearch.php?q={query}&output=json',
    description: 'Internet Archive'
  },

  // Existing APIs from BookAPIClient
  googleBooks: {
    priority: 4,
    enabled: true,
    description: 'Google Books API'
  },

  openLibrary: {
    priority: 5,
    enabled: true,
    description: 'Open Library'
  },

  worldCat: {
    priority: 6,
    enabled: true,
    description: 'WorldCat'
  },

  libraryThing: {
    priority: 7,
    enabled: true,
    description: 'LibraryThing'
  }
};

/**
 * Known publisher website patterns for scraping
 */
const PUBLISHER_PATTERNS = {
  'walther-koenig.de': {
    titleSelector: 'h1.product-title',
    authorSelector: '.product-author',
    descriptionSelector: '.product-description',
    isbnSelector: '.product-isbn',
    priceSelector: '.product-price',
    imageSelector: '.product-image img',
    specsSelector: '.product-specs'
  },

  'steidl.de': {
    titleSelector: 'h1',
    authorSelector: '.author',
    descriptionSelector: '.description',
    isbnSelector: '[data-isbn]',
    imageSelector: '.book-cover img'
  },

  'aperture.org': {
    titleSelector: 'h1.product-name',
    authorSelector: '.product-author',
    descriptionSelector: '.product-description',
    isbnSelector: '.product-isbn'
  },

  'moma.org': {
    titleSelector: 'h1',
    descriptionSelector: '.description',
    authorSelector: '.artist-name'
  },

  'loosejoints.biz': {
    titleSelector: '.product-title',
    authorSelector: '.product-vendor',
    descriptionSelector: '.product-description',
    priceSelector: '.price'
  },

  'photobooks.io': {
    titleSelector: 'h1',
    authorSelector: '.author',
    descriptionSelector: '.description'
  }
};

class BookMetadataAggregator {
  constructor(config = {}) {
    this.apiClient = new BookAPIClient(config.apiClient || {});
    this.config = {
      timeout: config.timeout || 20000,
      userAgent: config.userAgent || 'Hudson Street Library Metadata Aggregator',
      enablePublisherScraping: config.enablePublisherScraping !== false,
      sources: config.sources || DATA_SOURCES,
      ...config
    };

    this.results = {};
    this.metadata = {};
  }

  /**
   * Main entry point: search all sources and aggregate results
   */
  async searchAll(bookInfo) {
    this.results = {};
    console.log('\n🔍 COMPREHENSIVE METADATA SEARCH');
    console.log('═══════════════════════════════════════════════════');
    console.log(`Title: ${bookInfo.title}`);
    console.log(`Author: ${bookInfo.author || '(not specified)'}`);
    console.log(`Publisher: ${bookInfo.publisher || '(not specified)'}`);
    console.log(`ISBN: ${bookInfo.isbn || '(not specified)'}`);
    if (bookInfo.publisher_url) {
      console.log(`Publisher URL: ${bookInfo.publisher_url}`);
    }
    console.log('═══════════════════════════════════════════════════\n');

    const sources = this._getEnabledSources();

    // Search each source in priority order
    for (const source of sources) {
      await this._searchSource(source, bookInfo);
    }

    // Aggregate and merge all results
    return this._aggregateResults();
  }

  /**
   * Get enabled sources sorted by priority
   */
  _getEnabledSources() {
    return Object.entries(this.config.sources)
      .filter(([_, config]) => config.enabled)
      .sort(([_, a], [__, b]) => a.priority - b.priority)
      .map(([name, config]) => ({ name, ...config }));
  }

  /**
   * Search a specific data source
   */
  async _searchSource(source, bookInfo) {
    console.log(`\n📚 [${source.priority}] Searching: ${source.description}`);

    try {
      let result;

      switch (source.name) {
        case 'publishers':
          result = await this._searchPublisherWebsite(bookInfo);
          break;
        case 'loc':
          result = await this._searchLibraryOfCongress(bookInfo);
          break;
        case 'internetArchive':
          result = await this._searchInternetArchive(bookInfo);
          break;
        case 'googleBooks':
          result = await this.apiClient.searchGoogleBooks(bookInfo);
          break;
        case 'openLibrary':
          result = await this.apiClient.searchOpenLibrary(bookInfo);
          break;
        case 'worldCat':
          result = await this.apiClient.searchWorldCat(bookInfo);
          break;
        case 'libraryThing':
          result = await this.apiClient.searchLibraryThing(bookInfo);
          break;
        default:
          console.log(`  ⚠️  Unknown source: ${source.name}`);
          return;
      }

      if (result && result.found) {
        this.results[source.name] = result;
        console.log(`  ✅ Found data in ${source.description}`);
        this._displayResult(result);
      } else {
        console.log(`  ❌ No data found in ${source.description}`);
      }

    } catch (error) {
      console.log(`  ❌ Error searching ${source.description}: ${error.message}`);
      this.results[source.name] = { found: false, error: error.message };
    }
  }

  /**
   * Search publisher's website for book details
   */
  async _searchPublisherWebsite(bookInfo) {
    if (!bookInfo.publisher_url || !this.config.enablePublisherScraping) {
      return { found: false, reason: 'No publisher URL provided' };
    }

    console.log(`  🌐 Fetching: ${bookInfo.publisher_url}`);

    try {
      // Extract domain to determine scraping pattern
      const url = new URL(bookInfo.publisher_url);
      const domain = url.hostname.replace('www.', '');

      // Fetch the page
      const html = await this._fetchURL(bookInfo.publisher_url);

      // Use domain-specific pattern if available, otherwise generic
      const pattern = PUBLISHER_PATTERNS[domain] || this._detectGenericPattern(html);

      // Extract data using pattern
      const extracted = this._extractFromHTML(html, pattern);

      if (Object.keys(extracted).length > 0) {
        return {
          found: true,
          source: 'Publisher Website',
          sourceUrl: bookInfo.publisher_url,
          metadata: {
            ...extracted,
            _confidence: pattern ? 'high' : 'medium',
            _scrapeDate: new Date().toISOString()
          }
        };
      }

      return { found: false, reason: 'Could not extract data from publisher website' };

    } catch (error) {
      return { found: false, error: error.message };
    }
  }

  /**
   * Search Library of Congress
   */
  async _searchLibraryOfCongress(bookInfo) {
    try {
      // Build search query
      let query;
      if (bookInfo.isbn) {
        query = `isbn:${bookInfo.isbn}`;
      } else {
        const parts = [];
        if (bookInfo.title) parts.push(`title:"${bookInfo.title}"`);
        if (bookInfo.author) parts.push(`author:"${bookInfo.author}"`);
        query = parts.join(' AND ');
      }

      if (!query) {
        return { found: false, reason: 'Insufficient search parameters' };
      }

      const url = this.config.sources.loc.apiUrl.replace('{query}', encodeURIComponent(query));
      const data = await this._fetchJSON(url);

      if (data.results && data.results.length > 0) {
        const item = data.results[0];

        return {
          found: true,
          source: 'Library of Congress',
          metadata: {
            title: item.title,
            author: Array.isArray(item.contributor)
              ? item.contributor.join(', ')
              : (item.contributor || null),
            publisher: item.publisher,
            publishedDate: item.date,
            description: Array.isArray(item.description)
              ? item.description.join(' ')
              : (item.description || null),
            subjects: item.subject || [],
            lccn: item.lccn,
            imageUrl: item.image_url
          }
        };
      }

      return { found: false, reason: 'No results in Library of Congress' };

    } catch (error) {
      return { found: false, error: error.message };
    }
  }

  /**
   * Search Internet Archive
   */
  async _searchInternetArchive(bookInfo) {
    try {
      // Build search query
      let query = [];
      if (bookInfo.isbn) {
        query.push(`isbn:${bookInfo.isbn}`);
      }
      if (bookInfo.title) {
        query.push(`title:"${bookInfo.title}"`);
      }
      if (bookInfo.author) {
        query.push(`creator:"${bookInfo.author}"`);
      }

      if (query.length === 0) {
        return { found: false, reason: 'Insufficient search parameters' };
      }

      const queryString = query.join(' AND ') + ' AND mediatype:texts';
      const url = this.config.sources.internetArchive.apiUrl
        .replace('{query}', encodeURIComponent(queryString));

      const data = await this._fetchJSON(url);

      if (data.response && data.response.docs && data.response.docs.length > 0) {
        const item = data.response.docs[0];

        return {
          found: true,
          source: 'Internet Archive',
          metadata: {
            title: item.title,
            author: item.creator,
            publisher: item.publisher,
            publishedDate: item.date,
            description: item.description,
            subjects: item.subject || [],
            isbn: item.isbn,
            pages: item.imagecount,
            archiveUrl: `https://archive.org/details/${item.identifier}`,
            imageUrl: `https://archive.org/services/img/${item.identifier}`
          }
        };
      }

      return { found: false, reason: 'No results in Internet Archive' };

    } catch (error) {
      return { found: false, error: error.message };
    }
  }

  /**
   * Fetch URL and return HTML/text content with SSRF validation, timeout,
   * byte cap (10 MB), and validated redirect handling (up to 5 hops).
   */
  async _fetchURL(url, _redirectCount = 0) {
    const MAX_REDIRECTS = 5;
    const MAX_BYTES = 10 * 1024 * 1024; // 10 MB

    const validatedUrl = validateResearchURL(url);

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeout;

      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        fn(value);
      };

      const req = https.get(validatedUrl, {
        headers: {
          'User-Agent': this.config.userAgent,
          'Accept': 'text/html,application/xhtml+xml,application/json'
        }
      }, (res) => {
        // Handle 3xx redirects with SSRF re-validation on every hop
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          const location = res.headers.location;
          if (!location) {
            return settle(reject, new Error(`Redirect with no Location header (HTTP ${res.statusCode})`));
          }
          if (_redirectCount >= MAX_REDIRECTS) {
            return settle(reject, new Error(`Too many redirects (>${MAX_REDIRECTS})`));
          }
          let nextUrl;
          try {
            nextUrl = new URL(location, validatedUrl).href;
            validateResearchURL(nextUrl);
          } catch (err) {
            return settle(reject, new Error(`Unsafe redirect blocked: ${err.message}`));
          }
          clearTimeout(timeout);
          settled = true;
          return this._fetchURL(nextUrl, _redirectCount + 1).then(resolve, reject);
        }

        let data = '';
        let bytesReceived = 0;

        res.on('data', chunk => {
          bytesReceived += Buffer.byteLength(chunk);
          if (bytesReceived > MAX_BYTES) {
            req.destroy();
            return settle(reject, new Error('Response too large (>10 MB)'));
          }
          data += chunk;
        });

        res.on('end', () => {
          if (res.statusCode === 200) {
            settle(resolve, data);
          } else {
            settle(reject, new Error(`HTTP ${res.statusCode}`));
          }
        });

        res.on('error', (err) => {
          settle(reject, err);
        });
      });

      timeout = setTimeout(() => {
        req.destroy();
        settle(reject, new Error('Request timeout'));
      }, this.config.timeout);

      req.on('error', (err) => {
        settle(reject, err);
      });
    });
  }

  /**
   * Fetch URL and parse JSON
   */
  async _fetchJSON(url) {
    const html = await this._fetchURL(url);
    return JSON.parse(html);
  }

  /**
   * Extract a <meta> tag's content attribute for a given property/name key
   * without dynamic regex interpolation.
   */
  _extractMetaContent(html, key) {
    const target = key.toLowerCase();
    const metaTagRe = /<meta\b[^>]*>/gi;
    let match;
    while ((match = metaTagRe.exec(html)) !== null) {
      const tag = match[0];
      const propMatch = tag.match(/\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const propVal = (propMatch && (propMatch[1] ?? propMatch[2]) || '').trim().toLowerCase();
      if (propVal !== target) continue;
      const contentMatch = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const content = (contentMatch && (contentMatch[1] ?? contentMatch[2]) || '').trim();
      if (content) return content;
    }
    return '';
  }

  /**
   * Extract plain text from the first matching static HTML element (<title> or <h1>).
   */
  _extractStaticElementText(html, tagName) {
    const regex = tagName === 'h1'
      ? /<h1\b[^>]*>([\s\S]*?)<\/h1>/i
      : /<title\b[^>]*>([\s\S]*?)<\/title>/i;
    const match = html.match(regex);
    if (!match || !match[1]) return '';
    return match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * Extract metadata safely from HTML using standard OpenGraph/Twitter <meta>
   * tags and <title>/<h1> elements (never interpolating CSS selectors into RegExp).
   */
  _extractFromHTML(html, pattern) {
    const extracted = {};
    if (typeof html !== 'string' || !html) return extracted;

    const metaFields = [
      ['og:title', 'title'],
      ['twitter:title', 'title'],
      ['og:description', 'description'],
      ['twitter:description', 'description'],
      ['description', 'description'],
      ['og:image', 'image']
    ];

    for (const [metaKey, field] of metaFields) {
      if (extracted[field]) continue;
      const val = this._extractMetaContent(html, metaKey);
      if (val) extracted[field] = val;
    }

    if (!extracted.title) {
      const h1Text = this._extractStaticElementText(html, 'h1');
      if (h1Text) {
        extracted.title = h1Text;
      } else {
        const titleText = this._extractStaticElementText(html, 'title');
        if (titleText) extracted.title = titleText;
      }
    }

    return extracted;
  }

  /**
   * Detect generic HTML patterns (standard OpenGraph/Twitter meta tags and headings)
   */
  _detectGenericPattern(html) {
    const patterns = {};
    if (typeof html !== 'string' || !html) return patterns;

    const metaMap = [
      ['og:title', 'title'],
      ['og:description', 'description'],
      ['og:image', 'image'],
      ['twitter:title', 'title'],
      ['twitter:description', 'description']
    ];

    for (const [metaTag, field] of metaMap) {
      if (!patterns[field] && this._extractMetaContent(html, metaTag)) {
        patterns[field] = metaTag;
      }
    }

    if (!patterns.title) {
      if (this._extractStaticElementText(html, 'h1')) {
        patterns.title = 'h1';
      } else if (this._extractStaticElementText(html, 'title')) {
        patterns.title = 'title';
      }
    }

    return patterns;
  }

  /**
   * Aggregate results from all sources into comprehensive record
   */
  _aggregateResults() {
    console.log('\n📊 AGGREGATING RESULTS');
    console.log('═══════════════════════════════════════════════════');

    const aggregated = {
      sources: Object.keys(this.results).filter(k => this.results[k].found),
      confidence: this._calculateConfidence(),
      metadata: this._mergeMetadata()
    };

    console.log(`\nFound data in ${aggregated.sources.length} source(s):`);
    aggregated.sources.forEach(source => {
      console.log(`  ✓ ${this.results[source].source}`);
    });

    console.log(`\nConfidence: ${aggregated.confidence}`);
    console.log('\n═══════════════════════════════════════════════════\n');

    return aggregated;
  }

  /**
   * Calculate confidence score based on source agreement
   */
  _calculateConfidence() {
    const foundCount = Object.values(this.results).filter(r => r.found).length;
    const totalSources = Object.keys(this.config.sources).length;

    if (foundCount === 0) return 'none';
    if (foundCount === 1) return 'low';
    if (foundCount >= 2 && foundCount < 4) return 'medium';
    if (foundCount >= 4) return 'high';

    return 'medium';
  }

  /**
   * Merge metadata from all sources (priority-based)
   */
  _mergeMetadata() {
    const merged = {};

    // Fields to merge
    const fields = [
      'title', 'author', 'authors', 'publisher', 'publishedDate',
      'publication_year', 'description', 'isbn', 'pageCount', 'pages',
      'subjects', 'categories', 'imageUrl', 'price', 'binding'
    ];

    // Merge in priority order (earlier sources override later)
    const sortedResults = Object.entries(this.results)
      .filter(([_, result]) => result.found && result.metadata)
      .sort((a, b) => {
        const priorityA = this.config.sources[a[0]]?.priority || 999;
        const priorityB = this.config.sources[b[0]]?.priority || 999;
        return priorityA - priorityB;
      });

    for (const [sourceName, result] of sortedResults) {
      if (!result.metadata) continue;

      for (const field of fields) {
        if (result.metadata[field] && !merged[field]) {
          merged[field] = result.metadata[field];
          merged[`${field}_source`] = sourceName;
        }
      }
    }

    return merged;
  }

  /**
   * Display result in readable format
   */
  _displayResult(result) {
    if (!result.metadata) return;

    const fields = {
      'Title': result.metadata.title,
      'Author': result.metadata.author || result.metadata.authors?.join(', '),
      'Publisher': result.metadata.publisher,
      'Year': result.metadata.publishedDate || result.metadata.publication_year,
      'ISBN': result.metadata.isbn,
      'Pages': result.metadata.pageCount || result.metadata.pages,
      'Description': result.metadata.description?.substring(0, 100)
    };

    for (const [label, value] of Object.entries(fields)) {
      if (value) {
        console.log(`  ${label}: ${value}${value.length > 100 ? '...' : ''}`);
      }
    }
  }

  /**
   * Get statistics
   */
  getStats() {
    return {
      searchedSources: Object.keys(this.results).length,
      foundSources: Object.values(this.results).filter(r => r.found).length,
      apiStats: this.apiClient.getStats()
    };
  }
}

module.exports = { BookMetadataAggregator, DATA_SOURCES, PUBLISHER_PATTERNS };
