'use strict';

/**
 * Robust Variant, Size & Colour parser for Flipkart & Amazon reviews.
 * Extracts structured size, colour, and full variant string from raw format strips.
 */

function normalizeSize(s) {
  if (!s) return null;
  let val = String(s)
    .replace(/^[:\s-]+|[:\s-]+$/g, '')
    .trim();
  if (!val) return null;

  // Standard clothing sizes
  const upper = val.toUpperCase();
  const standardSizes = {
    XS: 'XS',
    S: 'S',
    M: 'M',
    L: 'L',
    XL: 'XL',
    XXL: 'XXL',
    '2XL': 'XXL',
    XXXL: '3XL',
    '3XL': '3XL',
    XXXXL: '4XL',
    '4XL': '4XL',
    '5XL': '5XL',
    FS: 'Free Size',
    FREESIZE: 'Free Size',
    'FREE SIZE': 'Free Size',
    FREE: 'Free Size',
  };

  if (standardSizes[upper]) {
    return standardSizes[upper];
  }

  // Handle "Size XL" or "Size: XL"
  const mPref = val.match(/^size\s*[:\s-]?\s*(.+)$/i);
  if (mPref) {
    const sub = mPref[1].trim().toUpperCase();
    if (standardSizes[sub]) return standardSizes[sub];
    val = mPref[1].trim();
  }

  // Capitalize first letter of each word if not standard
  return val.slice(0, 80);
}

function normalizeColor(c) {
  if (!c) return null;
  let val = String(c)
    .replace(/^[:\s-]+|[:\s-]+$/g, '')
    .trim();
  if (!val) return null;

  // Capitalize words cleanly
  return val
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
    .slice(0, 80);
}

function parseVariant(raw) {
  if (!raw) return { size: null, color: null, variant: null, cleanBody: null };
  let str = String(raw).trim();
  let cleanBody = null;

  // Check if text begins with "Variant: <variant> — <body text>"
  if (/^Variant:\s*/i.test(str)) {
    const parts = str.split(/\s+[—–]\s+/);
    if (parts.length > 1) {
      str = parts[0];
      cleanBody = parts.slice(1).join(' — ').trim();
    }
  }

  // Clean common prefixes and trailing tags
  str = str
    .replace(/^Variant:\s*/i, '')
    .replace(/^Review for:\s*/i, '')
    .replace(/Verified Purchase/gi, '')
    .trim()
    .replace(/^[|•,\s-]+|[|•,\s-]+$/g, '');

  if (!str) return { size: null, color: null, variant: null, cleanBody };

  let size = null;
  let color = null;

  // Split by common delimiters: • (Flipkart), | (Amazon), or comma if followed by attribute
  const chunks = str.split(/\s*[•|]\s*|\s*,\s*(?=(?:size|colo[u]?r|style|pattern|storage|waist)\b)/i);
  for (const chunk of chunks) {
    const trimmed = chunk.trim();
    if (!size) {
      const sm = trimmed.match(/^(?:size(?:\s*name)?)\s*[:\s-]?\s*(.+)$/i);
      if (sm) {
        size = normalizeSize(sm[1]);
        continue;
      }
    }
    if (!color) {
      const cm = trimmed.match(/^(?:colo(?:u)?r(?:\s*name)?)\s*[:\s-]?\s*(.+)$/i);
      if (cm) {
        color = normalizeColor(cm[1]);
        continue;
      }
    }
  }

  // Fallbacks using regex across the whole string
  if (!size) {
    const sm = str.match(/(?:^|[•,|;\s])size(?:\s*name)?\s*[:\s-]\s*([^•,|;\n]+)/i);
    if (sm) size = normalizeSize(sm[1]);
  }
  if (!color) {
    const cm = str.match(/(?:^|[•,|;\s])colo(?:u)?r(?:\s*name)?\s*[:\s-]\s*([^•,|;\n]+)/i);
    if (cm) color = normalizeColor(cm[1]);
  }

  return {
    size: size || null,
    color: color || null,
    variant: str.slice(0, 300) || null,
    cleanBody: cleanBody || null,
  };
}

module.exports = {
  parseVariant,
  normalizeSize,
  normalizeColor,
};
