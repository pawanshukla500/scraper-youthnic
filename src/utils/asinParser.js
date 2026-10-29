'use strict';

const xlsx = require('xlsx');

const ASIN_REGEX = /^[B0-9][A-Z0-9]{9}$/i;
const ASIN_IN_TEXT_REGEX = /\b([B0-9][A-Z0-9]{9})\b/gi;
const AMAZON_URL_ASIN_REGEX = /\/(?:dp|product|gp\/product)\/([B0-9][A-Z0-9]{9})/i;

function cleanToken(s) {
  if (s == null) return '';
  return String(s).replace(/^["']|["']$/g, '').trim();
}

function extractAsinFromToken(token) {
  const t = cleanToken(token);
  if (!t) return null;

  // Direct 10-char ASIN
  if (ASIN_REGEX.test(t)) {
    return t.toUpperCase();
  }

  // URL matching
  const urlMatch = t.match(AMAZON_URL_ASIN_REGEX);
  if (urlMatch && urlMatch[1]) {
    return urlMatch[1].toUpperCase();
  }

  return null;
}

/**
 * Extracts ASINs from an arbitrary array of strings / text tokens.
 */
function extractFromTokens(tokens) {
  const asins = [];
  for (const tok of tokens) {
    const direct = extractAsinFromToken(tok);
    if (direct) {
      asins.push(direct);
      continue;
    }
    // Search within token
    const str = String(tok || '');
    let m;
    const re = new RegExp(ASIN_IN_TEXT_REGEX.source, 'gi');
    while ((m = re.exec(str))) {
      asins.push(m[1].toUpperCase());
    }
  }
  return asins;
}

/**
 * Parse raw text (newlines, commas, spaces, tabs).
 */
function parseText(text) {
  if (!text) return [];
  const lines = String(text).split(/[\r\n]+/);
  const out = [];
  for (const line of lines) {
    const parts = line.split(/[,\t;|]+/).map((p) => p.trim()).filter(Boolean);
    const tokens = parts.length ? parts : line.split(/\s+/).map((p) => p.trim()).filter(Boolean);
    const found = extractFromTokens(tokens);
    out.push(...found);
  }
  return out;
}

/**
 * Parse Excel or CSV buffer.
 */
function parseSpreadsheetBuffer(buffer) {
  if (!buffer || !buffer.length) return [];
  const wb = xlsx.read(buffer, { type: 'buffer' });
  const out = [];

  for (const sheetName of wb.SheetNames) {
    const sheet = wb.Sheets[sheetName];
    if (!sheet) continue;
    const rawRows = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    if (!rawRows.length) continue;

    // Detect header row in first 10 rows
    let asinCol = -1;
    let headerRowIdx = -1;
    for (let r = 0; r < Math.min(rawRows.length, 10); r++) {
      const row = rawRows[r].map((c) => String(c || '').toLowerCase().trim());
      for (let c = 0; c < row.length; c++) {
        const val = row[c];
        if (
          val === 'asin' ||
          val.includes('asin') ||
          val.includes('amazon asin') ||
          val.includes('product asin') ||
          val.includes('item asin')
        ) {
          asinCol = c;
          headerRowIdx = r;
          break;
        }
      }
      if (asinCol !== -1) break;
    }

    if (asinCol !== -1) {
      // Pull specifically from the ASIN column
      for (let r = headerRowIdx + 1; r < rawRows.length; r++) {
        const row = rawRows[r];
        if (!row) continue;
        const cell = row[asinCol];
        const asin = extractAsinFromToken(cell);
        if (asin) out.push(asin);
      }
    } else {
      // Scan all cells across rows
      for (const row of rawRows) {
        if (!Array.isArray(row)) continue;
        for (const cell of row) {
          const asin = extractAsinFromToken(cell);
          if (asin) {
            out.push(asin);
          } else {
            const str = String(cell || '');
            let m;
            const re = new RegExp(ASIN_IN_TEXT_REGEX.source, 'gi');
            while ((m = re.exec(str))) {
              out.push(m[1].toUpperCase());
            }
          }
        }
      }
    }
  }

  return out;
}

/**
 * Parse any user input: raw text, file buffer, base64 file, or array.
 */
function parseAsinsInput({ rawText, fileBuffer, fileBase64, filename, asins } = {}) {
  const collected = [];

  if (Array.isArray(asins)) {
    for (const a of asins) {
      const parsed = extractAsinFromToken(a);
      if (parsed) collected.push(parsed);
    }
  }

  if (rawText) {
    collected.push(...parseText(rawText));
  }

  let buf = fileBuffer;
  if (!buf && fileBase64) {
    const cleaned = String(fileBase64).replace(/^data:[^;]+;base64,/, '');
    buf = Buffer.from(cleaned, 'base64');
  }

  if (buf && buf.length > 0) {
    const isCsvOrTxt = filename && (filename.toLowerCase().endsWith('.csv') || filename.toLowerCase().endsWith('.txt'));
    if (isCsvOrTxt) {
      try {
        collected.push(...parseText(buf.toString('utf8')));
      } catch (_) {
        collected.push(...parseSpreadsheetBuffer(buf));
      }
    } else {
      try {
        collected.push(...parseSpreadsheetBuffer(buf));
      } catch (_) {
        collected.push(...parseText(buf.toString('utf8')));
      }
    }
  }

  // Deduplicate preserving original submission order
  const seen = new Set();
  const unique = [];
  for (const asin of collected) {
    const upper = String(asin).toUpperCase().trim();
    if (ASIN_REGEX.test(upper) && !seen.has(upper)) {
      seen.add(upper);
      unique.push(upper);
    }
  }

  return unique;
}

module.exports = {
  ASIN_REGEX,
  extractAsinFromToken,
  parseText,
  parseSpreadsheetBuffer,
  parseAsinsInput,
};
