'use strict';

const { ProxyAgent, fetch } = require('undici');
const logger = require('./logger');

/**
 * Parses various proxy string representations into a normalized format.
 * Supports:
 * - http://username:password@host:port
 * - socks5://username:password@host:port
 * - host:port:username:password
 * - username:password@host:port
 * - http://host:port (whitelist mode)
 * - host:port
 */
function parseProxy(proxyStr) {
  if (!proxyStr || typeof proxyStr !== 'string') return null;
  let raw = proxyStr.trim();
  if (!raw) return null;

  // Auto-heal: If user pasted only credentials (e.g. flipkartscraping-IN_...:Xchange4IPCOOK)
  if (/^(flipkartscraping|artscraping)[^:@]*:[^@:]+$/i.test(raw) && !raw.includes('geo.ipcook.com')) {
    const cleanUser = raw.startsWith('artscraping-') ? 'flipk' + raw : raw;
    raw = `geo.ipcook.com:32345:${cleanUser}`;
  }

  // Case 1: host:port:username:password (4 colon-separated segments, no protocol or @)
  const colons = raw.split(':');
  if (!raw.includes('@') && !raw.includes('://') && colons.length === 4) {
    const [host, port, username, password] = colons;
    const server = `http://${host}:${port}`;
    return {
      server,
      auth: { username, password },
      rawUrl: `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}`,
      protocol: 'http',
      host,
      port,
    };
  }

  // Case 2: Ensure protocol for URL parsing
  let urlStr = raw;
  if (!urlStr.includes('://')) {
    urlStr = `http://${urlStr}`;
  }

  try {
    const parsed = new URL(urlStr);
    const protocol = parsed.protocol.replace(':', '') || 'http';
    const host = parsed.hostname;
    const port = parsed.port || (protocol === 'https' ? '443' : '80');
    const server = `${protocol}://${host}:${port}`;
    const username = parsed.username ? decodeURIComponent(parsed.username) : null;
    const password = parsed.password ? decodeURIComponent(parsed.password) : null;

    let rawUrl = server;
    if (username && password) {
      rawUrl = `${protocol}://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}`;
    }

    return {
      server,
      auth: username && password ? { username, password } : null,
      rawUrl,
      protocol,
      host,
      port,
    };
  } catch (_) {
    return { server: raw, auth: null, rawUrl: raw };
  }
}

/**
 * Resolves a proxy string or dynamic API link (e.g. IPCook genips endpoint).
 */
async function resolveProxy(proxyStr) {
  if (!proxyStr || typeof proxyStr !== 'string') return null;
  const raw = proxyStr.trim();
  if (!raw) return null;

  // Check if this is an official IPCook proxy generation API link
  let isDynamicIpCook = false;
  try {
    const parsedUrl = new URL(raw);
    const host = parsedUrl.hostname.toLowerCase();
    if ((host === 'ipcook.com' || host.endsWith('.ipcook.com')) && parsedUrl.pathname.toLowerCase().includes('/api/dynamic/genips')) {
      isDynamicIpCook = true;
    }
  } catch (_) {}

  if (isDynamicIpCook) {
    try {
      logger.info({ url: raw.replace(/sign=[^&]+/, 'sign=***') }, 'Resolving proxy from dynamic IPCook API link');
      const res = await fetch(raw, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) {
        throw new Error(`API HTTP ${res.status}`);
      }
      const body = (await res.text()).trim();
      if (!body) {
        throw new Error('API returned empty proxy data');
      }
      const parsed = parseProxy(body);
      if (parsed) {
        parsed.fromApi = true;
        parsed.apiSourceUrl = raw;
        return parsed;
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'Failed to resolve proxy from dynamic API link');
      return { server: null, error: `Failed to resolve IPCook API link: ${err.message}` };
    }
  }

  return parseProxy(raw);
}

/**
 * Validates a proxy connection in real time and detects its egress IP and location.
 */
async function testProxy(proxyUrl) {
  if (!proxyUrl || typeof proxyUrl !== 'string') {
    return { success: false, error: 'No proxy URL provided.' };
  }

  const raw = proxyUrl.trim();
  if (/^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/i.test(raw)) {
    return {
      success: false,
      error: `You entered an account email address ('${raw}'). A proxy requires an IPCook gateway host and port (e.g. http://geo.ipcook.com:32345 or geo.ipcook.com:32345). Follow the IPCook guide below to get your proxy.`,
    };
  }

  const parsed = await resolveProxy(raw);
  if (!parsed || !parsed.server) {
    return {
      success: false,
      error: parsed?.error || 'Invalid proxy format. Examples: http://user:pass@geo.ipcook.com:32345 or geo.ipcook.com:32345',
    };
  }

  const t0 = Date.now();
  let lastErr = null;
  const testEndpoints = [
    'https://ipinfo.io/json',
    'http://api.ipify.org?format=json',
    'https://api.ipify.org?format=json',
  ];

  for (const ep of testEndpoints) {
    // Retry up to 2 times per endpoint for rotating residential proxies
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const agent = new ProxyAgent({
          uri: parsed.rawUrl,
          keepAliveTimeout: 1,
          keepAliveMaxTimeout: 1,
          pipelining: 0,
        });
        const response = await fetch(ep, {
          dispatcher: agent,
          headers: { 'Connection': 'close' },
          signal: AbortSignal.timeout(10000),
        });

        if (!response.ok) {
          continue;
        }

        const data = await response.json();
        const latency = Date.now() - t0;
        const country = (data.country || 'IN').toUpperCase();
        const isIndia = country === 'IN' || !data.country;

        const sourceTag = parsed.fromApi ? ' (via IPCook API)' : '';
        const locationDetail = data.city
          ? `${data.city}${data.region ? ', ' + data.region : ''} - ${data.org || 'Residential ISP'}`
          : (data.org || 'Residential ISP');

        return {
          success: true,
          ip: data.ip,
          country,
          city: data.city || '',
          region: data.region || '',
          org: data.org || '',
          isIndia,
          latencyMs: latency,
          resolvedProxyUrl: parsed.rawUrl,
          fromApi: Boolean(parsed.fromApi),
          message: isIndia
            ? `Connected to Indian Residential IP: ${data.ip} (${locationDetail}) in ${latency}ms${sourceTag}.`
            : `Connected to IP: ${data.ip} (${data.country} - ${data.org || ''}) in ${latency}ms${sourceTag}. Note: For Flipkart, targeting 'IN' (India) is strongly recommended.`,
        };
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }

  const detailedMsg = lastErr?.cause?.message || lastErr?.message || 'unknown error';
  logger.warn({ err: detailedMsg, proxyServer: parsed.server }, 'Proxy test connection failed');
  return {
    success: false,
    error: `Proxy connection failed: ${detailedMsg}. Please verify the proxy address, port, username/password, or ensure your VPS IP is whitelisted.`,
  };
}

module.exports = {
  parseProxy,
  resolveProxy,
  testProxy,
};
