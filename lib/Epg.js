'use strict';

const SEGMENT_HOURS = 6;
const PAST_HOURS = 3; // keep a bit of the past for programs that are still running
const AHEAD_HOURS = 18; // the rest of today and tonight; each 6-hour segment holds every channel, so this sets the RAM use
const OFF_AIR = /^geen uitzending\b|^pas d'émission\b|^no broadcast\b/i;

const pad = (n) => String(n).padStart(2, '0');

/**
 * TV guide from the "epgPackager-lite" service: one JSON per 6-hour segment for all channels at once
 * (path /be/<lang>/events/segments/YYYYMMDDHH0000, segment hours 00/06/12/18).
 * Only the channels of the account are kept, with the few fields the app needs.
 */
class Epg {
  constructor({ api, logger, getChannels, getWantedIds, getLang }) {
    this.api = api;
    this.logger = logger;
    this.getChannels = getChannels;
    this.getWantedIds = getWantedIds || (() => new Set(getChannels().map((c) => c.id)));
    this.getLang = getLang;
    this.segments = new Map(); // key -> { loadedAt, ok }
    this.events = new Map(); // channelId -> [{ id, title, start, end }] sorted by start (unix s)
    this._loading = null;
  }

  // Which segment keys cover [from, to]? The keys are consecutive 6-hour labels; whether the server means
  // UTC or local time does not matter here, because the window is wide and events carry absolute times
  // (overlap is deduplicated by id).
  _segmentKeys(fromMs, toMs) {
    const keys = new Set();
    const step = SEGMENT_HOURS * 3600 * 1000;
    for (let t = Math.floor(fromMs / step) * step; t <= toMs; t += step) {
      const d = new Date(t);
      keys.add(`${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(Math.floor(d.getUTCHours() / 6) * 6)}`);
    }
    return [...keys];
  }

  async refresh() {
    if (this._loading) return this._loading;
    this._loading = this._refresh().finally(() => { this._loading = null; });
    return this._loading;
  }

  async _refresh() {
    const now = Date.now();
    const keys = this._segmentKeys(now - PAST_HOURS * 3600e3, now + AHEAD_HOURS * 3600e3);
    const wanted = this.getWantedIds();
    const base = await this.api.serviceUrl('epgPackager-lite');
    const lang = this.getLang();
    let loaded = 0;
    for (const key of keys) {
      const seg = this.segments.get(key);
      // reload a segment after 6 h (late programme changes), retry a failed one after 30 min
      if (seg && now - seg.loadedAt < (seg.ok ? 6 * 3600e3 : 30 * 60e3)) continue;
      try {
        const data = await this.api.get(`${base}/be/${lang}/events/segments/${key}0000`);
        this._merge(data, wanted);
        this.segments.set(key, { loadedAt: now, ok: true });
        loaded++;
      } catch (err) {
        this.segments.set(key, { loadedAt: now, ok: false });
        if (err.status !== 404) this.logger.error('[epg]', key, err.message);
      }
    }
    this._prune(now / 1000 - PAST_HOURS * 3600);
    for (const k of [...this.segments.keys()]) if (!keys.includes(k)) this.segments.delete(k);
    if (loaded) this.logger.log(`[epg] ${loaded} segment(s) loaded, ${this.count} programs, until ${new Date(this.until * 1000).toISOString()}`);
  }

  _merge(data, wanted) {
    for (const entry of (data && data.entries) || []) {
      if (!entry || !wanted.has(entry.channelId)) continue;
      const list = this.events.get(entry.channelId) || [];
      const ids = new Set(list.map((e) => e.id));
      for (const ev of entry.events || []) {
        if (!ev || !ev.id || ids.has(ev.id) || OFF_AIR.test(ev.title || '')) continue;
        ids.add(ev.id);
        list.push({
          id: ev.id, title: ev.title || '', start: Number(ev.startTime), end: Number(ev.endTime),
        });
        // only these four fields are kept; the rest of the (large) segment is garbage right away
      }
      list.sort((a, b) => a.start - b.start);
      this.events.set(entry.channelId, list);
    }
  }

  _prune(beforeS) {
    for (const [ch, list] of this.events) {
      const kept = list.filter((e) => e.end > beforeS);
      if (kept.length) this.events.set(ch, kept);
      else this.events.delete(ch);
    }
  }

  get count() {
    let n = 0;
    for (const list of this.events.values()) n += list.length;
    return n;
  }

  get until() {
    let max = 0;
    for (const list of this.events.values()) if (list.length) max = Math.max(max, list[list.length - 1].end);
    return max;
  }

  /** { current, next } for a channel at a moment (ms). */
  nowNext(channelId, atMs = Date.now()) {
    const t = atMs / 1000;
    const list = this.events.get(channelId) || [];
    const i = list.findIndex((e) => e.start <= t && e.end > t);
    if (i >= 0) return { current: list[i], next: list[i + 1] || null };
    return { current: null, next: list.find((e) => e.start > t) || null };
  }

  /** Programs whose title contains `query`, on air now; sorted by channel number. */
  searchNow(query, atMs = Date.now()) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const t = atMs / 1000;
    const out = [];
    for (const ch of this.getChannels()) {
      const ev = (this.events.get(ch.id) || []).find((e) => e.start <= t && e.end > t);
      if (ev && ev.title.toLowerCase().includes(q)) out.push({ channel: ch, event: ev });
    }
    return out.sort((a, b) => (Number(a.channel.number) || 9999) - (Number(b.channel.number) || 9999));
  }

  /** Programs starting in (fromS, toS], all channels. */
  startingBetween(fromS, toS) {
    const out = [];
    for (const ch of this.getChannels()) {
      for (const ev of this.events.get(ch.id) || []) {
        if (ev.start > toS) break;
        if (ev.start > fromS) out.push({ channel: ch, event: ev });
      }
    }
    return out;
  }
}

module.exports = Epg;
