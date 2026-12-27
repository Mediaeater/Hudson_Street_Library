'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { describe, it, beforeEach, afterEach } = require('mocha');

const { sanitizeHtml, safeUrl, escapeHtml } = require('../scripts/utils/html-sanitize');
const {
  parseAccessionDate,
  formatAccessionDate,
  stripHtml,
  formatDescription,
} = require('../.eleventy.js');
const CSVHandler = require('../scripts/utils/csv-handler');
const { BookAPIClient } = require('../scripts/utils/book-api-client');
const { BookMetadataAggregator } = require('../scripts/utils/book-metadata-aggregator');
const { BookResearchClient } = require('../scripts/utils/book-research-client');
const { Logger, sanitizeMetadata } = require('../scripts/utils/logger');
const { coverFileExists, existingCoverPath } = require('../scripts/utils/cover-path');
const { setBookFields } = require('../scripts/set-book-fields');

describe('Pre-Production Audit Regression Suite', () => {
  describe('html-sanitize utilities', () => {
    it('strips scripts, iframes, event handlers, and javascript: hrefs while preserving safe editorial markup', () => {
      const dirty = '<p class="mt-6">Hello <em>world</em> <script>alert(1)</script><iframe src="https://evil.test"></iframe><a href="javascript:alert(1)" onclick="evil()">bad</a> <a href="https://example.com/book" style="color:red">good</a></p>';
      const clean = sanitizeHtml(dirty);
      assert.ok(clean.includes('<p class="mt-6">'));
      assert.ok(clean.includes('<em>world</em>'));
      assert.ok(!clean.includes('<script'));
      assert.ok(!clean.includes('alert(1)'));
      assert.ok(!clean.includes('<iframe'));
      assert.ok(!clean.includes('onclick'));
      assert.ok(!clean.includes('javascript:'));
      assert.ok(!clean.includes('style='));
      assert.ok(clean.includes('<a href="https://example.com/book" target="_blank" rel="noopener noreferrer">good</a>'));
    });

    it('safeUrl allows only http(s), mailto, relative /, and # fragments', () => {
      assert.strictEqual(safeUrl('https://example.com/a'), 'https://example.com/a');
      assert.strictEqual(safeUrl('/books/foo_bar_1/'), '/books/foo_bar_1/');
      assert.strictEqual(safeUrl('#section'), '#section');
      assert.strictEqual(safeUrl('mailto:info@hudsonstreetlibrary.com'), 'mailto:info@hudsonstreetlibrary.com');
      assert.strictEqual(safeUrl('javascript:alert(1)'), '');
      assert.strictEqual(safeUrl('DATA:text/html,<script>alert(1)</script>'), '');
      assert.strictEqual(safeUrl('//evil.com/phish'), '');
      assert.strictEqual(safeUrl('/\\evil.com'), '');
    });

    it('escapeHtml encodes all HTML metacharacters', () => {
      assert.strictEqual(escapeHtml('<img "x" & \'y\'>'), '&lt;img &quot;x&quot; &amp; &#39;y&#39;&gt;');
    });
  });

  describe('Eleventy filters hardening', () => {
    it('formatDescription escapes decoded HTML entities before wrapping paragraphs', () => {
      const out = formatDescription('&lt;img src=x onerror=alert(1)&gt;\n\nSecond &amp; safe');
      assert.ok(!out.includes('<img'), `Unexpected raw tag in ${out}`);
      assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'));
      assert.ok(out.includes('<p>Second &amp; safe</p>'));
    });

    it('stripHtml does not throw RangeError on out-of-range numeric HTML entities', () => {
      assert.doesNotThrow(() => stripHtml('Bad entity &#99999999; and &#x110000; and &#65;'));
      assert.strictEqual(stripHtml('Bad entity &#99999999; and &#65;'), 'Bad entity &#99999999; and A');
    });

    it('parseAccessionDate and formatAccessionDate reject impossible calendar dates instead of rolling over', () => {
      assert.strictEqual(parseAccessionDate('2025-02-31'), null);
      assert.strictEqual(parseAccessionDate('2025-04-31'), null);
      assert.strictEqual(parseAccessionDate('February 30, 2025'), null);
      assert.strictEqual(formatAccessionDate('2025-02-31'), '2025-02-31');
      assert.strictEqual(formatAccessionDate('2025-02-28'), 'February 28, 2025');
    });

    it('parseAccessionDate parses ISO and Month Day, Year consistently at noon UTC', () => {
      const a = parseAccessionDate('2025-10-29');
      const b = parseAccessionDate('October 29, 2025');
      assert.ok(a && b);
      assert.strictEqual(a.getTime(), b.getTime());
    });
  });

  describe('CSVHandler strict write safety & backup collision protection', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsl-audit-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('updateBook refuses to overwrite CSV when read encounters a parse/recovery error', async () => {
      const csvPath = path.join(tmpDir, 'books.csv');
      const brokenCsv = 'id,title,author_full_name\n1,"Good Book","Author A"\n2,"Broken "unclosed quote,Author B\n';
      fs.writeFileSync(csvPath, brokenCsv);

      const res = await CSVHandler.updateBook('1', { title: 'Updated' }, csvPath, { allowedDir: tmpDir });
      assert.strictEqual(res.success, false);
      assert.strictEqual(fs.readFileSync(csvPath, 'utf8'), brokenCsv, 'Source CSV must remain untouched');
    });

    it('createBackup does not overwrite an existing same-second backup', () => {
      const csvPath = path.join(tmpDir, 'books.csv');
      fs.writeFileSync(csvPath, 'id,title\n1,V1\n');
      const b1 = CSVHandler.createBackup(csvPath, { allowedDir: tmpDir });
      fs.writeFileSync(csvPath, 'id,title\n1,V2\n');
      const b2 = CSVHandler.createBackup(csvPath, { allowedDir: tmpDir });
      assert.notStrictEqual(b1, b2);
      assert.ok(fs.readFileSync(b1, 'utf8').includes('V1'));
      assert.ok(fs.readFileSync(b2, 'utf8').includes('V2'));
    });

    it('setBookFields neutralizes CSV formula prefixes and creates a backup', () => {
      const catDir = path.join(tmpDir, 'catalog');
      fs.mkdirSync(catDir, { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'wings.json'), JSON.stringify([{
        slug: 'art', name: 'Art', file: 'catalog/art.csv', isDefault: true, live: true,
        idBlock: [1, 9999], itemPath: 'books'
      }]));
      const csvFile = path.join(catDir, 'art.csv');
      fs.writeFileSync(csvFile, '"id","title","notes"\n"1","Book One",\n');

      setBookFields('1', { notes: '=CMD|calc' }, { dataDir: tmpDir });
      const written = fs.readFileSync(csvFile, 'utf8');
      assert.ok(written.includes("'=CMD|calc"), `Expected formula neutralization in: ${written}`);
      const backupsDir = path.join(tmpDir, 'backups', 'writes');
      assert.ok(fs.existsSync(backupsDir) && fs.readdirSync(backupsDir).length >= 1);
    });
  });

  describe('API, Aggregator, Research, Logger, and Cover-Path hardening', () => {
    it('BookMetadataAggregator._fetchURL enforces SSRF blocking', async () => {
      const agg = new BookMetadataAggregator();
      await assert.rejects(
        () => agg._fetchURL('https://169.254.169.254/latest/meta-data/'),
        /Internal network access denied/
      );
      await assert.rejects(
        () => agg._fetchURL('http://example.com/book'),
        /Only HTTPS URLs are allowed/
      );
    });

    it('BookAPIClient redacts LIBRARY_THING_API_KEY and accepts ISBN-10 ending in X', () => {
      const prev = process.env.LIBRARY_THING_API_KEY;
      process.env.LIBRARY_THING_API_KEY = 'SUPER_SECRET_LT_KEY_123';
      try {
        const client = new BookAPIClient();
        const safe = client._redactSecrets('https://covers.librarything.com/SUPER_SECRET_LT_KEY_123/large/isbn/039331072X');
        assert.ok(!safe.includes('SUPER_SECRET_LT_KEY_123'));
        assert.ok(safe.includes('[REDACTED]'));
        assert.strictEqual(client._normalizeIsbn('0-393-31072-x'), '039331072X');
      } finally {
        if (prev === undefined) delete process.env.LIBRARY_THING_API_KEY;
        else process.env.LIBRARY_THING_API_KEY = prev;
      }
    });

    it('BookResearchClient exposes searchGoogleBooksByTitle and close()', () => {
      const client = new BookResearchClient();
      assert.strictEqual(typeof client.searchGoogleBooksByTitle, 'function');
      assert.strictEqual(typeof client.close, 'function');
      assert.ok(!client.client.defaults.headers['User-Agent'].includes('example.com'));
      client.close();
    });

    it('Logger initializes currentLogFile synchronously and preserves benign cacheKey/sortKey', () => {
      const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsl-log-'));
      try {
        const logger = new Logger({ logDir: tmpLogDir, enableConsole: false, enableFile: false });
        assert.ok(logger.currentLogFile && logger.currentLogFile.endsWith('.log'));
        const meta = sanitizeMetadata({ cacheKey: 'abc', sortKey: 'title', apiKey: 'secret123', key: 'secret456' });
        assert.strictEqual(meta.cacheKey, 'abc');
        assert.strictEqual(meta.sortKey, 'title');
        assert.strictEqual(meta.apiKey, '[REDACTED]');
        assert.strictEqual(meta.key, '[REDACTED]');
      } finally {
        fs.rmSync(tmpLogDir, { recursive: true, force: true });
      }
    });

    it('coverFileExists handles relative srcDir and existingCoverPath trims image_url', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsl-cover-'));
      try {
        const imgDir = path.join(tmpDir, 'assets', 'images', 'books');
        fs.mkdirSync(imgDir, { recursive: true });
        fs.writeFileSync(path.join(imgDir, 'sample.jpg'), 'fakejpg');
        const relDir = path.relative(process.cwd(), tmpDir);
        assert.strictEqual(coverFileExists('/assets/images/books/sample.jpg', relDir), true);
        assert.strictEqual(
          existingCoverPath({ image_url: '  /assets/images/books/sample.jpg  ' }, { srcDir: relDir }),
          '/assets/images/books/sample.jpg'
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
