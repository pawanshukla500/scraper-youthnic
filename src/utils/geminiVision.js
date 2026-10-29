'use strict';

const https = require('https');
const config = require('../config');
const logger = require('./logger');

/**
 * Visual inspection of Flipkart Downloads History drawer using Gemini 2.5 Flash.
 */
async function analyzeDrawerScreenshot(imageInput) {
  const apiKey = (config.geminiApiKey || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return { ok: false, error: 'GEMINI_API_KEY is not configured' };
  }

  let base64Data = '';
  if (Buffer.isBuffer(imageInput)) {
    base64Data = imageInput.toString('base64');
  } else if (typeof imageInput === 'string') {
    base64Data = imageInput.replace(/^data:image\/[a-z]+;base64,/, '');
  } else {
    return { ok: false, error: 'Invalid image input' };
  }

  const payload = JSON.stringify({
    contents: [
      {
        parts: [
          {
            text: `You are an expert Flipkart Seller Hub UI inspector.
Analyze this screenshot of the Flipkart Seller Hub Downloads History drawer.
Look specifically at Row 1 (the very top row) of the Downloads History table under headers "Document", "File Type", "Requested On", "Status".

Determine:
1. Is the Downloads History drawer currently open on screen?
2. What is the status of Row 1 (the top-most row)?
   - Is it currently generating? (e.g. shows "Generating", "Generating 0%", progress bar, etc.)
   - If generating, what is the progress percentage or status text? (e.g. "0%", "45%", "90%")
   - Is it 100% completed and ready to download? (e.g. shows green checkmark with download icon button for Row 1).
   CRITICAL: Row 2 below it may have an older file with a download button, but you must strictly focus on ROW 1 (the latest requested listing file).

Respond in JSON format:
{
  "drawerOpen": boolean,
  "topRowStatus": "generating" | "ready" | "failed" | "not_found",
  "isGenerating": boolean,
  "percent": string,
  "isReady": boolean,
  "explanation": string
}`
          },
          {
            inline_data: {
              mime_type: 'image/jpeg',
              data: base64Data
            }
          }
        ]
      }
    ],
    generationConfig: {
      response_mime_type: 'application/json',
      temperature: 0.1,
    }
  });

  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
      method: 'POST',
      timeout: 15000,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) {
          logger.debug({ statusCode: res.statusCode, body: data.slice(0, 200) }, 'Gemini vision API returned non-200');
          return resolve({ ok: false, error: `Gemini API HTTP ${res.statusCode}` });
        }
        try {
          const parsed = JSON.parse(data);
          const rawText = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!rawText) return resolve({ ok: false, error: 'Empty response from Gemini' });
          const result = JSON.parse(rawText);
          resolve({
            ok: true,
            drawerOpen: Boolean(result.drawerOpen),
            topRowStatus: result.topRowStatus || 'unknown',
            isGenerating: Boolean(result.isGenerating),
            percent: result.percent || '',
            isReady: Boolean(result.isReady),
            explanation: result.explanation || '',
          });
        } catch (err) {
          resolve({ ok: false, error: 'Failed to parse Gemini vision response: ' + err.message });
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'Gemini vision request timed out' });
    });

    req.on('error', (err) => {
      resolve({ ok: false, error: err.message });
    });

    req.write(payload);
    req.end();
  });
}

module.exports = {
  analyzeDrawerScreenshot,
};
