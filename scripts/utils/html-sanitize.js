'use strict';

/**
 * Zero-dependency, strict allowlist HTML sanitizer, URL validator, and HTML escaper.
 *
 * Exports:
 *   - escapeHtml(text): escapes &, <, >, ", '
 *   - safeUrl(url): validates URLs against an explicit allowlist of safe schemes / paths
 *   - sanitizeHtml(html): strips dangerous blocks, comments, unknown tags, and unsafe attributes
 */

const ALLOWED_TAGS = new Set([
    'p', 'br', 'em', 'i', 'strong', 'b', 'q', 'blockquote',
    'h2', 'h3', 'hr', 'ul', 'ol', 'li', 'span', 'a'
]);

const VOID_TAGS = new Set(['br', 'hr']);

const DANGEROUS_BLOCK_TAGS = [
    'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math'
];

const SAFE_CLASS_RE = /^[a-zA-Z0-9 _-]+$/;

const NAMED_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' '
};

/**
 * Escape HTML special characters for safe text/attribute insertion.
 * @param {*} text
 * @returns {string}
 */
function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Decode common HTML character references (used before validating URLs/attributes
 * so obfuscated schemes like `&#106;avascript:` cannot bypass safeUrl).
 * @param {string} str
 * @returns {string}
 */
function decodeHtmlEntities(str) {
    return String(str).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity) => {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const code = parseInt(entity.slice(2), 16);
            if (!Number.isNaN(code) && code >= 0 && code <= 0x10ffff) {
                try { return String.fromCodePoint(code); } catch { return ''; }
            }
            return '';
        }
        if (entity.startsWith('#')) {
            const code = parseInt(entity.slice(1), 10);
            if (!Number.isNaN(code) && code >= 0 && code <= 0x10ffff) {
                try { return String.fromCodePoint(code); } catch { return ''; }
            }
            return '';
        }
        const lower = entity.toLowerCase();
        return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)
            ? NAMED_ENTITIES[lower]
            : match;
    });
}

/**
 * Validate a URL against a strict allowlist.
 * Accepts:
 *   - Relative paths starting with `/` (but NOT `//` or `/\`)
 *   - Fragment identifiers starting with `#`
 *   - `http://...`, `https://...`, `mailto:...`
 * Rejects `javascript:`, `data:`, `vbscript:`, `file:`, `//evil.com`,
 * control characters, or malformed URLs by returning `''`.
 *
 * @param {*} url
 * @returns {string}
 */
function safeUrl(url) {
    if (typeof url !== 'string') return '';
    const trimmed = url.trim();
    if (!trimmed) return '';

    // Reject ASCII control characters anywhere in the URL
    if (/[\x00-\x1F\x7F]/.test(trimmed)) return '';

    // Relative site path (single leading slash; disallow protocol-relative // and /\)
    if (trimmed.startsWith('/')) {
        if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return '';
        return trimmed;
    }

    // In-page fragment
    if (trimmed.startsWith('#')) {
        return trimmed;
    }

    // Must parse cleanly as an absolute URL with an allowlisted protocol
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return '';
    }

    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'http:' || protocol === 'https:') {
        // Require a non-empty hostname for http(s) URLs
        if (!parsed.hostname) return '';
        return trimmed;
    }

    if (protocol === 'mailto:') {
        return trimmed;
    }

    return '';
}

/**
 * Strip dangerous paired blocks (and their contents), self-closing/unclosed
 * dangerous tags, and HTML comments. Repeats until stable to defeat nested
 * evasion payloads like `<scr<script></script>ipt>`.
 * @param {string} input
 * @returns {string}
 */
function stripDangerousBlocks(input) {
    let prev;
    let out = input;
    const pairedRe = new RegExp(
        `<(${DANGEROUS_BLOCK_TAGS.join('|')})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>`,
        'gi'
    );
    const openOrSelfClosingRe = new RegExp(
        `<\\/?(${DANGEROUS_BLOCK_TAGS.join('|')})(?:\\s[^>]*)?\\/?>`,
        'gi'
    );

    let iterations = 0;
    do {
        prev = out;
        // Strip HTML comments (and unclosed trailing comment)
        out = out.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
        // Strip dangerous paired elements with their inner content
        out = out.replace(pairedRe, '');
        // Strip any remaining unclosed or self-closing dangerous tags
        out = out.replace(openOrSelfClosingRe, '');
        iterations++;
    } while (out !== prev && iterations < 10);

    return out;
}

/**
 * Parse raw attribute string from inside an opening tag into [name, value] pairs.
 * @param {string} attrString
 * @returns {Array<[string, string]>}
 */
function parseAttributes(attrString) {
    const attrs = [];
    const len = attrString.length;
    let i = 0;

    while (i < len) {
        // Skip whitespace and stray slashes
        while (i < len && /[\s/]/.test(attrString[i])) i++;
        if (i >= len) break;

        // Read attribute name
        const nameStart = i;
        while (i < len && !/[\s=/>]/.test(attrString[i])) i++;
        const name = attrString.slice(nameStart, i).toLowerCase();
        if (!name) {
            i++;
            continue;
        }

        // Skip whitespace after name
        while (i < len && /\s/.test(attrString[i])) i++;

        let value = '';
        if (i < len && attrString[i] === '=') {
            i++; // consume '='
            while (i < len && /\s/.test(attrString[i])) i++;

            if (i < len && (attrString[i] === '"' || attrString[i] === "'")) {
                const quote = attrString[i++];
                const valStart = i;
                while (i < len && attrString[i] !== quote) i++;
                value = attrString.slice(valStart, i);
                if (i < len && attrString[i] === quote) i++;
            } else {
                const valStart = i;
                while (i < len && !/[\s>]/.test(attrString[i])) i++;
                value = attrString.slice(valStart, i);
            }
        }

        attrs.push([name, value]);
    }

    return attrs;
}

/**
 * Find the closing `>` of a tag starting at index `start` (pointing at `<`),
 * respecting quoted attribute values so `>` inside quotes does not terminate early.
 * Returns -1 if no closing `>` exists.
 * @param {string} html
 * @param {number} start
 * @returns {number}
 */
function findTagEnd(html, start) {
    let quote = null;
    for (let i = start + 1; i < html.length; i++) {
        const ch = html[i];
        if (quote) {
            if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === '>') {
            return i;
        }
    }
    return -1;
}

/**
 * Sanitize an HTML fragment using a strict tag and attribute allowlist.
 *
 * Allowed tags:
 *   p, br, em, i, strong, b, q, blockquote, h2, h3, hr, ul, ol, li, span, a
 * Allowed attributes:
 *   - class (only matching /^[a-zA-Z0-9 _-]+$/)
 *   - href on <a> (validated with safeUrl; external http(s) links automatically
 *     receive target="_blank" rel="noopener noreferrer")
 *
 * @param {*} html
 * @returns {string}
 */
function sanitizeHtml(html) {
    if (html === null || html === undefined) return '';
    const cleaned = stripDangerousBlocks(String(html));

    let out = '';
    let i = 0;
    const len = cleaned.length;

    while (i < len) {
        const lt = cleaned.indexOf('<', i);
        if (lt === -1) {
            out += cleaned.slice(i);
            break;
        }

        // Copy plain text preceding '<'
        if (lt > i) {
            out += cleaned.slice(i, lt);
        }

        // Check if this looks like an HTML tag or declaration/comment
        const nextChar = cleaned[lt + 1];
        if (!nextChar || !/[a-zA-Z/!?]/.test(nextChar)) {
            out += '&lt;';
            i = lt + 1;
            continue;
        }

        const gt = findTagEnd(cleaned, lt);
        if (gt === -1) {
            // Unclosed tag: escape '<' so browsers cannot parse it as a tag
            out += '&lt;';
            i = lt + 1;
            continue;
        }

        const rawInside = cleaned.slice(lt + 1, gt).trim();
        i = gt + 1;

        if (!rawInside || rawInside.startsWith('!') || rawInside.startsWith('?')) {
            continue;
        }

        const isClosing = rawInside.startsWith('/');
        const tagBody = isClosing ? rawInside.slice(1).trim() : rawInside;
        const nameMatch = tagBody.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
        if (!nameMatch) {
            continue;
        }

        const tagName = nameMatch[1].toLowerCase();
        if (!ALLOWED_TAGS.has(tagName)) {
            // Unknown tag: strip tag itself, keep inner text
            continue;
        }

        if (isClosing) {
            if (!VOID_TAGS.has(tagName)) {
                out += `</${tagName}>`;
            }
            continue;
        }

        // Opening tag (or void tag)
        let rawAttrs = tagBody.slice(nameMatch[0].length);
        // Strip trailing self-closing slash
        rawAttrs = rawAttrs.replace(/\/\s*$/, '');

        const parsedAttrs = parseAttributes(rawAttrs);
        const safeAttrs = [];
        let seenClass = false;
        let seenHref = false;
        let isExternalHttp = false;

        for (const [attrName, rawVal] of parsedAttrs) {
            if (attrName === 'class' && !seenClass) {
                const decoded = decodeHtmlEntities(rawVal).trim();
                if (decoded && SAFE_CLASS_RE.test(decoded)) {
                    safeAttrs.push(`class="${decoded}"`);
                    seenClass = true;
                }
            } else if (tagName === 'a' && attrName === 'href' && !seenHref) {
                const decoded = decodeHtmlEntities(rawVal);
                const validated = safeUrl(decoded);
                if (validated) {
                    safeAttrs.push(`href="${escapeHtml(validated)}"`);
                    if (/^https?:\/\//i.test(validated)) {
                        isExternalHttp = true;
                    }
                    seenHref = true;
                }
            }
        }

        if (tagName === 'a' && isExternalHttp) {
            safeAttrs.push('target="_blank"');
            safeAttrs.push('rel="noopener noreferrer"');
        }

        const attrPart = safeAttrs.length > 0 ? ' ' + safeAttrs.join(' ') : '';
        out += `<${tagName}${attrPart}>`;
    }

    return out;
}

module.exports = {
    sanitizeHtml,
    safeUrl,
    escapeHtml
};
