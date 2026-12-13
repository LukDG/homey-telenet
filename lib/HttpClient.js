'use strict';

const https = require('https');
const { URL } = require('url');

const DEFAULT_TIMEOUT = 15000;

class HttpError extends Error {
  constructor(status, body, url) {
    super(`HTTP ${status} on ${url}`);
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

/**
 * Minimal HTTPS client with a cookie jar.
 * The LG Horizon backend hands out the access token as a cookie, so cookies
 * from the auth call have to be sent along with every later request.
 */
class HttpClient {
  constructor({ timeout = DEFAULT_TIMEOUT } = {}) {
    this.timeout = timeout;
    this.cookies = new Map(); // name -> { value, domain, path }
  }

  clearCookies() {
    this.cookies.clear();
  }

  setCookie(name, value, domain) {
    this.cookies.set(name, { value, domain: domain || null, path: '/' });
  }

  _storeCookies(setCookie, host) {
    if (!setCookie) return;
    const list = Array.isArray(setCookie) ? setCookie : [setCookie];
    for (const line of list) {
      const parts = line.split(';').map((p) => p.trim());
      const [nameValue, ...attrs] = parts;
      const eq = nameValue.indexOf('=');
      if (eq < 1) continue;
      const name = nameValue.slice(0, eq);
      const value = nameValue.slice(eq + 1);
      let domain = host;
      let expired = false;
      for (const attr of attrs) {
        const [k, v] = attr.split('=');
        const key = (k || '').toLowerCase();
        if (key === 'domain' && v) domain = v.replace(/^\./, '');
        if (key === 'max-age' && Number(v) <= 0) expired = true;
        if (key === 'expires' && v && Date.parse(v) < Date.now()) expired = true;
      }
      if (expired || value === '') this.cookies.delete(name);
      else this.cookies.set(name, { value, domain, path: '/' });
    }
  }

  _cookieHeader(host) {
    const out = [];
    for (const [name, c] of this.cookies) {
      if (!c.domain || host === c.domain || host.endsWith(`.${c.domain}`) || this._sameSite(host, c.domain)) {
        out.push(`${name}=${c.value}`);
      }
    }
    return out.join('; ');
  }

  // Service hosts differ (spark-prod-be.gnp.cloud.telenet.tv, prod.spark.telenettv.be, ...).
  // Cookies set on one Telenet host are accepted on the others, so match on the last two labels.
  _sameSite(a, b) {
    const tail = (h) => h.split('.').slice(-2).join('.');
    return tail(a) === tail(b);
  }

  request(method, url, { json, headers = {}, timeout } = {}) {
    const u = new URL(url);
    const body = json !== undefined ? Buffer.from(JSON.stringify(json)) : null;
    const hdrs = {
      accept: 'application/json',
      'user-agent': 'Mozilla/5.0 (Homey; be.lukdg.telenet)',
      ...headers,
    };
    if (body) {
      hdrs['content-type'] = 'application/json';
      hdrs['content-length'] = body.length;
    }
    const cookie = this._cookieHeader(u.hostname);
    if (cookie) hdrs.cookie = cookie;

    return new Promise((resolve, reject) => {
      const req = https.request({
        method,
        hostname: u.hostname,
        port: u.port || 443,
        path: `${u.pathname}${u.search}`,
        headers: hdrs,
        timeout: timeout || this.timeout,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          this._storeCookies(res.headers['set-cookie'], u.hostname);
          const text = Buffer.concat(chunks).toString('utf8');
          let data = text;
          try { data = text ? JSON.parse(text) : null; } catch (e) { /* not json */ }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
          else reject(new HttpError(res.statusCode, data, `${u.hostname}${u.pathname}`));
        });
      });
      req.on('timeout', () => req.destroy(new Error(`Timeout on ${u.hostname}${u.pathname}`)));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  get(url, opts) { return this.request('GET', url, opts); }

  post(url, json, opts = {}) { return this.request('POST', url, { ...opts, json }); }
}

module.exports = { HttpClient, HttpError };
