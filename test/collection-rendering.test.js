const { expect } = require('chai');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { loadCatalogSync } = require('../scripts/utils/catalog');

describe('CSV-driven rendering', function() {
  this.timeout(120000);

  let siteDir;
  let ownsSiteDir = false;

  before(() => {
    if (process.env.SITE_DIR) {
      siteDir = path.resolve(process.env.SITE_DIR);
    } else {
      // Build into a throwaway gitignored directory (_tmp_*) inside the project
      // root (Eleventy v3 requires --output to stay inside the project) so local
      // test runs never clobber _site/.
      const projectRoot = path.resolve(__dirname, '..');
      siteDir = fs.mkdtempSync(path.join(projectRoot, '_tmp_site_'));
      ownsSiteDir = true;
      const relOut = path.relative(projectRoot, siteDir);
      execFileSync('npx', ['@11ty/eleventy', '--quiet', `--output=${relOut}`], {
        cwd: projectRoot,
        stdio: 'pipe',
        env: { ...process.env, HSL_SKIP_WEB_IMAGES: '1' }
      });
    }
  });

  after(() => {
    if (ownsSiteDir && siteDir) {
      fs.rmSync(siteDir, { recursive: true, force: true });
    }
  });

  it('generates one detail page per CSV row across all wings', () => {
    const totalRows = loadCatalogSync().data.length;
    const booksDir = path.join(siteDir, 'books');
    const bookDirs = fs.readdirSync(booksDir)
      .filter(f => fs.statSync(path.join(booksDir, f)).isDirectory());
    expect(bookDirs.length).to.be.at.least(totalRows);
  });

  it('generates one collection page per collection config', () => {
    const configs = fs.readdirSync('src/_data/collections').filter(f => f.endsWith('.json'));
    configs.forEach(f => {
      const slug = path.basename(f, '.json');
      expect(fs.existsSync(path.join(siteDir, 'collections', `${slug}.html`)),
        `Missing page for ${slug}`).to.be.true;
    });
  });

  it('Purple Magazine collection includes all Volume V CSV issues', () => {
    const config = JSON.parse(fs.readFileSync('src/_data/collections/purple-magazine.json', 'utf8'));
    const collectionRe = new RegExp(config.matchBy.titleRegex, 'i');
    const volV = config.sections.find(s => s.label === 'Volume V');
    expect(volV, 'Volume V section missing from purple-magazine.json').to.exist;
    const volVRe = new RegExp(volV.filter.titleRegex, 'i');

    const volVRows = loadCatalogSync().data.filter(
      row => collectionRe.test(row.title || '') && volVRe.test(row.title || '')
    );
    expect(volVRows.length).to.be.greaterThan(0);

    const html = fs.readFileSync(path.join(siteDir, 'collections', 'purple-magazine.html'), 'utf8');
    expect(html).to.include('Volume V');
    for (const row of volVRows) {
      expect(html, `Missing Volume V issue id ${row.id} ("${row.title}")`).to.include(`_${row.id}/`);
    }
  });
});
