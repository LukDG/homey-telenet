'use strict';

const EventEmitter = require('events');
const v8 = require('v8');
const mqtt = require('mqtt');
const { HorizonApi, AuthError } = require('./HorizonApi');
const { PLATFORM_TYPES } = require('./const');
const Epg = require('./Epg');

const RECONNECT_MIN = 5000;
const RECONNECT_MAX = 60000;
const TOKEN_CHECK_INTERVAL = 60 * 60 * 1000;
const CHANNEL_REFRESH_INTERVAL = 12 * 60 * 60 * 1000;
const QUOTA_INTERVAL = 15 * 60 * 1000;
const EPG_INTERVAL = 60 * 60 * 1000;
const TICK_INTERVAL = 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeId(length = 10) {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < length; i++) out += letters[Math.floor(Math.random() * letters.length)];
  return out;
}

function emptyPlayback() {
  return {
    uiType: null, // mainUI | apps
    sourceType: null, // linear | reviewBuffer | replay | nDVR | localDVR | VOD | app
    channelId: null,
    channelName: null,
    channelNumber: null,
    program: null,
    episode: null,
    eventId: null,
    startTime: null, // unix s
    endTime: null,
    duration: null, // s, when there is no start/end (VOD)
    position: null, // s into the program, as reported by the box
    positionAt: null, // ms timestamp of that report
    srcEventId: null, // ids as the box sent them, to recognise "same program, new position"
    srcRecordingId: null,
    srcTitleId: null,
    image: null,
    speed: null,
    appName: null,
  };
}

/**
 * One Telenet account: REST API, the MQTT connection and the state of every TV-box.
 * Events:
 *   'box'      (deviceId, state)   state of a box changed
 *   'account'  (status)            connected / error / auth_failed
 */
class TelenetAccount extends EventEmitter {
  constructor({ homey, logger }) {
    super();
    this.setMaxListeners(50);
    this.homey = homey;
    this.logger = logger;
    this.api = null;
    this.client = null;
    this.clientId = makeId(10);
    this.customer = null;
    this.profileId = null;
    this.lang = 'nl';
    this.entitlements = { ids: [], features: [] };
    this.channels = new Map(); // id -> channel as shown in lists (favourites order or Telenet order)
    this.allChannels = new Map(); // id -> every entitled channel (lookups for whatever the box plays)
    this.profiles = [];
    this.favorites = [];
    this.numbering = 'telenet'; // effective: favorites | telenet
    this.boxes = new Map(); // deviceId -> box
    this.quota = null;
    this.status = 'idle'; // idle | connecting | connected | error | auth_failed
    this.lastError = null;
    this._reconnectDelay = RECONNECT_MIN;
    this._reconnectTimer = null;
    this._timers = [];
    this._stopped = false;
    this._uiSeq = new Map();
    this._uiTs = new Map();
    this._uiAsked = new Map();
    this.epg = null;
    this._stillBust = new Map();
    this.recordings = []; // newest first
    this._recTimer = null;
    this._lastTick = Math.floor(Date.now() / 1000);
  }

  log(...args) { this.logger.log('[account]', ...args); }

  /**
   * Memory figures. Homey's app sandbox does not allow reading the process RSS (process.memoryUsage()
   * throws ENOENT uv_resident_set_memory there), so fall back to V8's own heap statistics.
   */
  static memory() {
    const mb = (b) => (b == null ? null : Math.round((b / 1048576) * 10) / 10);
    try {
      const m = process.memoryUsage();
      return { rss: mb(m.rss), heapUsed: mb(m.heapUsed), heapTotal: mb(m.heapTotal), external: mb(m.external + (m.arrayBuffers || 0)) };
    } catch (e) {
      try {
        const h = v8.getHeapStatistics();
        return {
          rss: null, heapUsed: mb(h.used_heap_size), heapTotal: mb(h.total_heap_size), external: mb(h.external_memory),
        };
      } catch (e2) {
        return { rss: null, heapUsed: null, heapTotal: null, external: null };
      }
    }
  }

  logMemory(when = '') {
    const m = TelenetAccount.memory();
    this.logger.log(`[mem]${m.rss != null ? ` rss=${m.rss} MB` : ''} heap=${m.heapUsed}/${m.heapTotal} MB buffers=${m.external} MB`
      + `${this.epg ? ` guide=${this.epg.count} programs` : ' guide=off'}${when ? ` (${when})` : ''}`);
  }

  error(...args) { this.logger.error('[account]', ...args); }

  _setStatus(status, err) {
    this.status = status;
    this.lastError = err ? (err.message || String(err)) : null;
    this.emit('account', status);
  }

  get refreshToken() { return this.homey.settings.get('refresh_token') || ''; }

  get hasToken() { return !!this.refreshToken; }

  /** Start (or restart) with the stored refresh token. */
  async start() {
    await this.stop();
    this._stopped = false;
    if (!this.hasToken) {
      this._setStatus('idle');
      return;
    }
    this._setStatus('connecting');
    this.api = new HorizonApi({
      refreshToken: this.refreshToken,
      log: { log: (...a) => this.log(...a), error: (...a) => this.error(...a) },
      onTokenRefresh: (token, expiry) => {
        this.homey.settings.set('refresh_token', token);
        this.homey.settings.set('refresh_token_expiry', expiry);
      },
    });
    try {
      await this.api.refresh();
      await this._loadAccount();
      await this._connectMqtt();
    } catch (err) {
      this._handleError(err);
      if (!(err instanceof AuthError)) this._scheduleRestart();
      return;
    }
    this._timers.push(this.homey.setInterval(() => this._tokenCheck(), TOKEN_CHECK_INTERVAL));
    this._timers.push(this.homey.setInterval(() => this._refreshChannels().catch((e) => this.error('channels', e.message)), CHANNEL_REFRESH_INTERVAL));
    this.epg = null;
    if (this.homey.settings.get('epg_enabled') === false) {
      this.log('[epg] TV guide switched off in the settings');
    } else {
      this.epg = new Epg({
        api: this.api,
        logger: this.logger,
        getChannels: () => this.getChannelList(),
        // only the channels in the lists (your favourites), not every channel of the subscription
        getWantedIds: () => new Set(this.channels.keys()),
        getLang: () => this.lang,
      });
      const refreshEpg = () => this.epg.refresh()
        .then(() => this.logMemory('after TV guide refresh'))
        .catch((e) => this.error('epg', e.message));
      refreshEpg();
      this._timers.push(this.homey.setInterval(refreshEpg, EPG_INTERVAL));
    }
    this._timers.push(this.homey.setInterval(() => this.logMemory(), 15 * 60 * 1000));
    this._timers.push(this.homey.setInterval(() => this._watchdog(), 60 * 1000));
    this._lastTick = Math.floor(Date.now() / 1000);
    this._timers.push(this.homey.setInterval(() => this._tick().catch((e) => this.error('tick', e.message)), TICK_INTERVAL));
    if (this.hasRecording) {
      this._refreshQuota();
      this.refreshRecordings().catch((e) => this.error('recordings', e.message));
      this._timers.push(this.homey.setInterval(() => {
        this._refreshQuota();
        this.refreshRecordings().catch((e) => this.error('recordings', e.message));
      }, QUOTA_INTERVAL));
    }
  }

  /**
   * Store a new refresh token and restart. If the new token does not work,
   * the previous (rotated) token is put back so a typo does not log the user out.
   */
  async setToken(token) {
    const previous = this.refreshToken;
    this.homey.settings.set('refresh_token', (token || '').trim());
    await this.start();
    if (this.status === 'connected') return;
    const error = this.lastError || 'Could not connect';
    if (this.status === 'auth_failed' && previous) {
      this.homey.settings.set('refresh_token', previous);
      this.start().catch((e) => this.error('restore', e.message));
    }
    throw new Error(error);
  }

  async logout() {
    this.homey.settings.unset('refresh_token');
    this.homey.settings.unset('refresh_token_expiry');
    await this.stop();
    this._setStatus('idle');
  }

  async stop() {
    this._stopped = true;
    for (const t of this._timers) this.homey.clearInterval(t);
    this._timers = [];
    if (this._reconnectTimer) this.homey.clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    if (this._graceTimer) this.homey.clearTimeout(this._graceTimer);
    this._graceTimer = null;
    if (this.client) {
      const c = this.client;
      this.client = null;
      try { c.removeAllListeners(); c.on('error', () => {}); c.end(true); } catch (e) { /* ignore */ }
    }
  }

  _handleError(err) {
    if (err instanceof AuthError) {
      this.error('Authentication failed:', err.message);
      this._setStatus('auth_failed', err);
    } else {
      this.error('Error:', err.message || err);
      this._setStatus('error', err);
    }
  }

  _scheduleRestart() {
    if (this._reconnectTimer || this._stopped) return;
    const delay = this._reconnectDelay;
    this._reconnectDelay = Math.min(this._reconnectDelay * 2, RECONNECT_MAX);
    this.log(`Retrying in ${Math.round(delay / 1000)} s`);
    this._reconnectTimer = this.homey.setTimeout(() => {
      this._reconnectTimer = null;
      this.start().catch((e) => this.error('restart', e.message));
    }, delay);
  }

  async _tokenCheck() {
    if (!this.api || !this.api.isTokenExpiring()) return;
    try {
      await this.api.refresh();
    } catch (err) {
      this._handleError(err);
    }
  }

  // ---------------------------------------------------------------- account data

  get hasRecording() {
    const f = this.entitlements.features || [];
    return f.includes('PVR') || f.includes('LOCALDVR');
  }

  async _loadAccount() {
    this.customer = await this.api.getCustomer();
    const profiles = this.customer.profiles || [];
    this.profiles = profiles.map((p) => ({
      id: p.profileId, name: p.name || p.profileId, favorites: (p.favoriteChannels || []).length,
    }));
    const wanted = this.homey.settings.get('profile_id');
    // default: the first profile that has favourites (that is what the box shows), else the first one
    const profile = profiles.find((p) => p.profileId === wanted)
      || profiles.find((p) => (p.favoriteChannels || []).length) || profiles[0];
    this.profileId = profile ? profile.profileId : null;
    this.lang = (profile && profile.options && profile.options.lang) || 'nl';
    this.favorites = (profile && profile.favoriteChannels) || [];

    const ent = await this.api.getEntitlements();
    this.entitlements = {
      ids: (ent.entitlements || []).map((e) => e.id).filter(Boolean),
      features: ent.features || [],
    };
    await this._refreshChannels();

    const seen = new Set();
    for (const raw of this.customer.assignedDevices || []) {
      if (!raw.deviceId) continue;
      seen.add(raw.deviceId);
      const existing = this.boxes.get(raw.deviceId);
      const platform = PLATFORM_TYPES[raw.platformType] || {};
      const box = existing || {
        id: raw.deviceId, state: 'UNKNOWN', ...emptyPlayback(), updatedAt: null,
      };
      box.name = (raw.settings && raw.settings.deviceFriendlyName) || raw.deviceId;
      box.platformType = raw.platformType || null;
      box.manufacturer = platform.manufacturer || null;
      box.model = platform.model || null;
      box.hashedCPEId = raw.hashedCPEId || null;
      this.boxes.set(raw.deviceId, box);
    }
    for (const id of [...this.boxes.keys()]) if (!seen.has(id)) this.boxes.delete(id);
    this.log(`Account loaded: ${this.boxes.size} box(es), ${this.channels.size} channels (${this.numbering} numbering, profile ${this.profileId}), features ${this.entitlements.features.join(',') || '-'}`);
  }

  async _refreshChannels() {
    const list = await this.api.getChannels(this.customer.cityId, this.lang);
    const ent = new Set(this.entitlements.ids);
    const all = new Map();
    const byNumber = new Map();
    for (const ch of list || []) {
      if (!ch || !ch.id || !ch.name || ch.isHidden) continue;
      const products = ch.linearProducts || [];
      if (ent.size && !products.some((p) => ent.has(p))) continue;
      const channel = {
        id: ch.id,
        name: ch.name,
        lcn: ch.logicalChannelNumber != null ? String(ch.logicalChannelNumber) : null,
        number: ch.logicalChannelNumber != null ? String(ch.logicalChannelNumber) : null,
        logo: (ch.logo && ch.logo.focused) || null,
        streamImage: (ch.imageStream && (ch.imageStream.full || ch.imageStream.small)) || null,
        isRadio: !!ch.isRadio,
      };
      all.set(channel.id, channel);
      // Keep one entry per channel number (the last one, usually HD over SD).
      byNumber.set(channel.number || channel.id, channel);
    }
    this.allChannels = all;

    const setting = this.homey.settings.get('channel_numbering') || 'favorites';
    const favs = this.favorites.filter((id) => all.has(id));
    if (setting === 'favorites' && favs.length) {
      // The box numbers favourites 1, 2, 3... in the order of the profile, and zaps to that number.
      this.numbering = 'favorites';
      this.channels = new Map(favs.map((id, i) => [id, { ...all.get(id), number: String(i + 1) }]));
    } else {
      this.numbering = 'telenet';
      const sorted = [...byNumber.values()].sort((a, b) => (Number(a.number) || 9999) - (Number(b.number) || 9999));
      this.channels = new Map(sorted.map((c) => [c.id, c]));
    }
  }

  /** A channel by id: as shown in the lists, or any entitled channel (without a number in favourites mode). */
  getChannel(id) {
    if (!id) return null;
    const shown = this.channels.get(id);
    if (shown) return shown;
    const any = this.allChannels.get(id);
    if (!any) return null;
    return this.numbering === 'favorites' ? { ...any, number: null } : any;
  }

  async _refreshQuota() {
    try {
      const q = await this.api.getRecordingQuota();
      if (q && q.quota) {
        this.quota = { quota: q.quota, occupied: q.occupied || 0, percent: Math.round(((q.occupied || 0) / q.quota) * 1000) / 10 };
        for (const box of this.boxes.values()) this.emit('box', box.id, box);
      }
    } catch (e) {
      this.error('quota', e.message);
    }
  }

  // ---------------------------------------------------------------- recordings

  _scheduleRecordingRefresh() {
    if (this._recTimer) return;
    this._recTimer = this.homey.setTimeout(() => {
      this._recTimer = null;
      this.refreshRecordings().catch((e) => this.error('recordings', e.message));
      this._refreshQuota();
    }, 15000);
  }

  static _unix(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return v > 1e12 ? Math.round(v / 1000) : v;
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : Math.round(t / 1000);
  }

  _normalizeRecording(r) {
    const type = String(r.type || '').toLowerCase();
    const ch = this.getChannel(r.channelId);
    const ep = r.mostRelevantEpisode || {};
    const base = {
      title: r.title || r.showTitle || '',
      channelId: r.channelId || null,
      channelName: ch ? ch.name : null,
      image: (r.poster && r.poster.url) || null,
      ongoing: String(r.recordingState || ep.recordingState || '').toLowerCase() === 'ongoing',
    };
    if (type === 'single') {
      return {
        ...base,
        kind: 'single',
        id: r.id,
        playId: r.id,
        episode: r.episodeTitle || null,
        start: TelenetAccount._unix(r.startTime),
        duration: r.duration || null,
      };
    }
    if (type === 'season' || type === 'show') {
      const showId = type === 'season' ? (r.showId || r.id) : r.id;
      return {
        ...base,
        kind: 'show',
        id: `${showId}|${r.channelId || ''}`,
        count: r.noOfEpisodes || 0,
        start: TelenetAccount._unix(ep.startTime || r.startTime),
      };
    }
    return null;
  }

  async refreshRecordings() {
    if (!this.api || !this.hasRecording) return this.recordings;
    const res = await this.api.getRecordings(this.profileId, this.lang);
    this.recordings = ((res && res.data) || []).map((r) => this._normalizeRecording(r)).filter(Boolean);
    this.log(`[rec] ${this.recordings.length} recording item(s)`);
    this.emit('recordings', this.recordings);
    return this.recordings;
  }

  /** Episodes of a recorded series ("showId|channelId"), oldest first. */
  async getEpisodes(showKey) {
    const [showId, channelId] = String(showKey).split('|');
    const res = await this.api.getShowEpisodes(showId, channelId, this.profileId, this.lang);
    const ch = this.getChannel(channelId);
    return ((res && res.data) || []).map((r) => {
      const se = r.seasonNumber != null && r.episodeNumber != null && String(r.seasonNumber).length < 4
        ? `S${String(r.seasonNumber).padStart(2, '0')}E${String(r.episodeNumber).padStart(2, '0')} ` : '';
      return {
        kind: 'single',
        id: r.id,
        playId: r.episodeId || r.id,
        title: r.showTitle || r.title || '',
        episode: `${se}${r.episodeTitle || ''}`.trim() || null,
        channelId: r.channelId || channelId,
        channelName: ch ? ch.name : null,
        image: (r.poster && r.poster.url) || null,
        start: TelenetAccount._unix(r.startTime),
        ongoing: String(r.recordingState || '').toLowerCase() === 'ongoing',
      };
    });
  }

  /** Resolve a recording item (single or series) to something playable: a series plays its newest episode. */
  async resolvePlayable(id) {
    let item = this.recordings.find((r) => r.id === id || r.playId === id);
    if (!item && !this.recordings.length) {
      await this.refreshRecordings();
      item = this.recordings.find((r) => r.id === id || r.playId === id);
    }
    if (!item && String(id).includes('|')) item = { kind: 'show', id };
    if (!item) return { kind: 'single', playId: id, title: id };
    if (item.kind === 'single') return item;
    const episodes = (await this.getEpisodes(item.id)).filter((e) => !e.ongoing);
    episodes.sort((a, b) => (b.start || 0) - (a.start || 0));
    return episodes[0] || null;
  }

  getChannelList() { return [...this.channels.values()]; }

  findChannel(query) {
    if (query == null) return null;
    const q = String(query).trim().toLowerCase();
    const list = [...this.getChannelList(), ...[...this.allChannels.values()].filter((c) => !this.channels.has(c.id)).map((c) => this.getChannel(c.id))];
    return list.find((c) => c.id.toLowerCase() === q)
      || list.find((c) => c.number === q)
      || list.find((c) => c.name.toLowerCase() === q)
      || list.find((c) => c.name.toLowerCase().startsWith(q))
      || null;
  }

  // ---------------------------------------------------------------- MQTT

  async _connectMqtt() {
    const [url, token] = await Promise.all([this.api.getMqttBrokerUrl(), this.api.getMqttToken()]);
    this.log(`MQTT connecting to ${url}`);
    await new Promise((resolve, reject) => {
      const client = mqtt.connect(url, {
        clientId: this.clientId,
        username: this.api.householdId,
        password: token,
        protocolVersion: 4,
        // No MQTT pings: Telenet's broker does not answer them, which made the client drop the
        // connection every ~90 s ("Keepalive timeout"). A watchdog checks the connection instead.
        keepalive: 0,
        clean: true,
        reconnectPeriod: 0, // reconnect ourselves with a fresh token
        connectTimeout: 15000,
        wsOptions: { headers: { 'Sec-WebSocket-Protocol': 'mqtt, mqttv3.1, mqttv3.11' } },
      });
      this.client = client;
      let settled = false;
      client.once('connect', () => {
        settled = true;
        resolve();
      });
      client.on('error', (err) => {
        this.error('MQTT error:', err.message);
        if (!settled) { settled = true; reject(err); }
      });
      client.on('close', () => {
        if (this.client !== client) return;
        this.log('MQTT connection closed');
        this.client = null;
        if (this._stopped) return;
        // Keep the last known state during a short reconnect: no "unavailable" flapping and no
        // false "came online" triggers. Only when reconnecting keeps failing does it become an error.
        this._setStatus('reconnecting');
        if (this._graceTimer) this.homey.clearTimeout(this._graceTimer);
        this._graceTimer = this.homey.setTimeout(() => {
          this._graceTimer = null;
          if (this.status !== 'reconnecting') return;
          for (const box of this.boxes.values()) {
            box.state = 'UNKNOWN';
            this.emit('box', box.id, box);
          }
          this._setStatus('error', new Error('MQTT disconnected'));
        }, 90 * 1000);
        this._scheduleReconnectMqtt();
      });
      client.on('message', (topic, payload) => this._onMessage(topic, payload));
    });
    this._reconnectDelay = RECONNECT_MIN;
    this._onConnected();
  }

  _scheduleReconnectMqtt() {
    if (this._reconnectTimer || this._stopped) return;
    const delay = this._reconnectDelay;
    this._reconnectDelay = Math.min(this._reconnectDelay * 2, RECONNECT_MAX);
    this.log(`MQTT reconnect in ${Math.round(delay / 1000)} s`);
    this._reconnectTimer = this.homey.setTimeout(async () => {
      this._reconnectTimer = null;
      try {
        if (this.api.isTokenExpiring()) await this.api.refresh();
        await this._connectMqtt();
      } catch (err) {
        this._handleError(err);
        if (!(err instanceof AuthError)) this._scheduleReconnectMqtt();
      }
    }, delay);
  }

  _onConnected() {
    const hh = this.api.householdId;
    const topics = [
      hh,
      `${hh}/${this.clientId}`,
      `${hh}/+/status`,
      `${hh}/+/networkRecordings`,
      `${hh}/+/networkRecordings/capacity`,
      `${hh}/+/localRecordings`,
      `${hh}/+/localRecordings/capacity`,
      `${hh}/recordingStatus`,
      `${hh}/recordingStatus/lastUserAction`,
    ];
    // One by one: the broker refuses some topics for some accounts, and one refusal must not hide the rest.
    for (const topic of topics) {
      this.client.subscribe(topic, (err, granted) => {
        const refused = err || (granted && granted.some((g) => g.qos === 128));
        if (refused) this.logger.debug('[mqtt] subscription refused:', topic.replace(hh, '<household>'));
      });
    }
    this._publish(`${hh}/${this.clientId}/status`, {
      source: this.clientId,
      state: 'ONLINE_RUNNING',
      deviceType: 'HGO',
    });
    this.log('MQTT connected');
    this._setStatus('connected');
    this._lastRx = Date.now();
    this._probeAt = 0;
    for (const box of this.boxes.values()) {
      this.requestUiStatus(box.id);
      this._publish(`${hh}/${box.id}`, { id: makeId(8), type: 'CPE.capacity', source: this.clientId });
    }
  }

  _publish(topic, payload) {
    if (!this.client || !this.client.connected) throw new Error('Not connected to Telenet');
    this.logger.debug('[mqtt >]', topic, JSON.stringify(payload));
    this.client.publish(topic, JSON.stringify(payload));
  }

  /**
   * Connection watchdog (instead of MQTT pings). After 2 quiet minutes, re-subscribe to our own topic:
   * the broker answers with a SUBACK. No answer within a minute means a dead connection.
   */
  _watchdog() {
    if (!this.client || !this.client.connected || this.status !== 'connected') return;
    const now = Date.now();
    if (this._probeAt && this._lastRx < this._probeAt) {
      if (now - this._probeAt > 60 * 1000) {
        this.log('MQTT connection silent, reconnecting');
        this._probeAt = 0;
        this.client.end(true);
      }
      return;
    }
    // The broker closes a connection that has been quiet for 5 minutes, so probe well before that.
    if (now - this._lastRx > 2 * 60 * 1000) {
      this._probeAt = now;
      this.logger.debug('[mqtt] watchdog probe');
      try {
        // Re-subscribing to our own topic: the broker always answers with a SUBACK. (Publishing our own
        // status turned out not to be echoed after the first time.)
        this.client.subscribe(`${this.api.householdId}/${this.clientId}`, (err) => {
          if (!err) {
            this._lastRx = Date.now();
            this.logger.debug('[mqtt] watchdog ok');
          }
        });
      } catch (e) { /* closed meanwhile */ }
    }
  }

  _onMessage(topic, raw) {
    this._lastRx = Date.now();
    let msg;
    try { msg = JSON.parse(raw.toString('utf8')); } catch (e) { return; }
    this.logger.debug('[mqtt <]', topic, raw.toString('utf8').slice(0, 600));
    if (!msg || typeof msg !== 'object') return;

    if (/[Rr]ecording/.test(topic) && this.hasRecording) this._scheduleRecordingRefresh();
    if (msg.type === 'CPE.capacity') {
      const box = this.boxes.get(msg.source);
      if (box && msg.used != null) {
        box.localCapacityUsed = msg.used;
        this.emit('box', box.id, box);
      }
      return;
    }
    if (topic.includes('status') && msg.state && msg.source) {
      this._onStatus(msg.source, String(msg.state).toUpperCase());
      return;
    }
    if (msg.type === 'CPE.uiStatus' && msg.source) {
      this._onUiStatus(msg.source, msg).catch((e) => this.error('uiStatus', e.message));
    }
  }

  _onStatus(deviceId, state) {
    const box = this.boxes.get(deviceId);
    if (!box || box.state === state) return;
    const old = box.state;
    box.state = state;
    if (state !== 'ONLINE_RUNNING') Object.assign(box, emptyPlayback());
    box.updatedAt = Date.now();
    this.log(`${box.name}: ${old} -> ${state}`);
    this.emit('box', box.id, box);
    if (state === 'ONLINE_RUNNING') this.requestUiStatus(deviceId);
  }

  async _onUiStatus(deviceId, msg) {
    const box = this.boxes.get(deviceId);
    if (!box) return;
    if (box.state !== 'ONLINE_RUNNING') {
      // A UI status only comes from a running box.
      box.state = 'ONLINE_RUNNING';
    }
    const status = msg.status || {};
    const ps = status.playerState || {};
    const src = ps.source || {};
    const ts = Number(msg.messageTimeStamp) || 0;
    const last = this._uiTs.get(deviceId) || 0;
    this.log(`[ui] ${box.name}: ${status.uiStatus || '-'} ${ps.sourceType || (status.appsState && status.appsState.appName) || '-'}`
      + ` ch=${src.channelId || '-'} ev=${src.eventId || src.recordingId || src.titleId || '-'} speed=${ps.speed != null ? ps.speed : '-'} pos=${ps.relativePosition != null ? Math.round(ps.relativePosition / 1000) : '-'}`
      + ` ts=${ts || '-'}${last && ts && ts < last ? ' STALE' : ''}`);
    // Messages can arrive late or out of order (e.g. an answer to an older CPE.getUiStatus):
    // never let an older state overwrite a newer one.
    if (ts && last && ts < last) return;
    if (ts) this._uiTs.set(deviceId, ts);

    const seq = (this._uiSeq.get(deviceId) || 0) + 1;
    this._uiSeq.set(deviceId, seq);
    const next = emptyPlayback();
    next.uiType = status.uiStatus || null;

    if (status.uiStatus === 'apps' && status.appsState) {
      const app = status.appsState;
      if (app.appName && /launcher/i.test(app.appName) && box.channelName) {
        return; // launcher overlay: keep what was playing
      }
      this.log(`[ui] ${box.name}: app "${app.appName || app.id}" logo=${app.logoPath || '-'}`);
      next.sourceType = 'app';
      next.appName = app.appName || app.id || null;
      next.program = next.appName;
      next.image = app.logoPath || null;
    } else if (status.playerState) {
      next.sourceType = ps.sourceType || null;
      next.speed = ps.speed != null ? ps.speed : null;
      if (ps.relativePosition != null) {
        // For replay the position counts from the start of the session, which begins `prePadding` ms
        // before the program (seen in the logs: 300 s at the program's start, up to pre+program+post at the end).
        const pre = Number(src.prePadding) || 0;
        next.position = Math.max(0, (Number(ps.relativePosition) - pre) / 1000);
        next.positionAt = Date.now();
      }
      const same = box.sourceType === next.sourceType && box.updatedAt
        && ((src.eventId && src.eventId === box.srcEventId) || (src.recordingId && src.recordingId === box.srcRecordingId)
          || (src.titleId && src.titleId === box.srcTitleId));
      if (same) {
        // Same program (fast forward, rewind, pause sends a message every ~200 ms): keep what we know,
        // only the position and speed change. No metadata calls, no new picture.
        for (const k of ['channelId', 'channelName', 'channelNumber', 'logo', 'program', 'episode', 'eventId',
          'startTime', 'endTime', 'duration', 'image']) next[k] = box[k];
      } else {
        try {
          await this._fillPlayback(next, ps.sourceType, src);
        } catch (e) {
          this.error(`metadata for ${box.name}:`, e.message);
          if (src.channelId) this._fillChannel(next, src.channelId);
        }
      }
      next.srcEventId = src.eventId || null;
      next.srcRecordingId = src.recordingId || null;
      next.srcTitleId = src.titleId || null;
      if (!next.startTime && !next.duration && src.sessionStartTime && src.sessionEndTime) {
        next.duration = (Number(src.sessionEndTime) - Number(src.sessionStartTime)) / 1000;
      }
    }
    if (this._uiSeq.get(deviceId) !== seq) return; // a newer message arrived meanwhile
    Object.assign(box, next);
    box.updatedAt = Date.now();
    this.emit('box', box.id, box);
  }

  _fillChannel(target, channelId) {
    const ch = this.getChannel(channelId);
    target.channelId = channelId;
    target.channelName = ch ? ch.name : null;
    target.channelNumber = ch ? ch.number : null;
    target.logo = ch ? ch.logo : null;
    // The stream image is a live still of the channel. A new cache-busting parameter at most every
    // 10 minutes per channel: every new URL means downloading and decoding a large JPEG on the Homey.
    if (ch && ch.streamImage) {
      const now = Date.now();
      const bust = this._stillBust.get(channelId);
      let r = bust && now - bust.at < 10 * 60 * 1000 ? bust.r : null;
      if (r == null) {
        r = Math.floor(Math.random() * 1e6);
        this._stillBust.set(channelId, { r, at: now });
      }
      target.image = `${ch.streamImage}${ch.streamImage.includes('?') ? '&' : '?'}r=${r}`;
    } else {
      target.image = (ch && ch.logo) || null;
    }
  }

  async _fillPlayback(next, sourceType, src) {
    switch (sourceType) {
      case 'linear':
      case 'reviewBuffer':
      case 'replay': {
        if (src.channelId) this._fillChannel(next, src.channelId);
        if (!src.eventId) return;
        const ev = await this.api.getReplayEvent(src.eventId, this.lang);
        next.eventId = ev.eventId || src.eventId;
        next.program = ev.title || null;
        next.episode = ev.episodeName || null;
        next.startTime = Number(ev.startTime) || null;
        next.endTime = Number(ev.endTime) || null;
        // The program's own channel is leading (as in lghorizon); the player's channelId can lag behind.
        if (ev.channelId && ev.channelId !== next.channelId) {
          if (src.channelId) this.log(`[ui] channel mismatch: player ${src.channelId}, program ${ev.channelId}`);
          this._fillChannel(next, ev.channelId);
        }
        if (sourceType === 'replay') next.image = (await this.api.getIntentImage(next.eventId)) || next.image;
        return;
      }
      case 'nDVR': {
        if (!src.recordingId) return;
        const rec = await this.api.getRecordingDetails(this.customer.customerId, src.recordingId, this.profileId, this.lang);
        if (rec.channelId) this._fillChannel(next, rec.channelId);
        next.program = rec.showTitle || rec.title || null;
        next.episode = rec.episodeTitle || null;
        next.startTime = TelenetAccount._unix(rec.startTime);
        next.endTime = TelenetAccount._unix(rec.endTime);
        if (!next.endTime && rec.duration) next.duration = Number(rec.duration);
        next.image = (await this.api.getIntentImage(rec.id || src.recordingId)) || next.image;
        return;
      }
      case 'VOD': {
        if (!src.titleId) return;
        const vod = await this.api.getVodDetails(src.titleId, this.lang, this.profileId, this.customer.cityId);
        next.program = vod.seriesTitle || vod.title || null;
        next.episode = vod.seriesTitle ? vod.title : null;
        next.duration = Number(vod.duration) || null;
        next.image = (await this.api.getIntentImage(vod.id || src.titleId)) || null;
        return;
      }
      default:
        if (src.channelId) this._fillChannel(next, src.channelId);
    }
  }

  // ---------------------------------------------------------------- minute tick

  /**
   * Every minute: live TV moves on to the next program without a new message from the box,
   * so follow the guide for boxes on live TV, and let listeners (progress, guide triggers) update.
   */
  async _tick() {
    const nowS = Math.floor(Date.now() / 1000);
    const fromS = this._lastTick;
    this._lastTick = nowS;
    for (const box of this.boxes.values()) {
      if (box.state !== 'ONLINE_RUNNING') continue;
      if (box.sourceType === 'linear' && box.channelId && this.epg) {
        const { current } = this.epg.nowNext(box.channelId);
        if (current && current.id !== box.eventId && (!box.endTime || box.endTime <= nowS + 30)) {
          box.eventId = current.id;
          box.program = current.title;
          box.episode = null;
          box.startTime = current.start;
          box.endTime = current.end;
          try {
            const ev = await this.api.getReplayEvent(current.id, this.lang);
            box.program = ev.title || box.program;
            box.episode = ev.episodeName || null;
          } catch (e) { /* guide title is good enough */ }
          this._fillChannel(box, box.channelId); // fresh live still
          box.updatedAt = Date.now();
        }
      }
      this.emit('box', box.id, box);
    }
    this.emit('tick', fromS, nowS);
  }

  /** Guide rows for the widget: every channel with what's on now and next. */
  getGuide(atMs = Date.now()) {
    return this.getChannelList().map((ch) => {
      const { current, next } = this.epg ? this.epg.nowNext(ch.id, atMs) : {};
      return { channel: ch, current: current || null, next: next || null };
    });
  }

  // ---------------------------------------------------------------- commands

  getBox(deviceId) { return this.boxes.get(deviceId) || null; }

  requestUiStatus(deviceId) {
    // one request is enough when the connect and the box's own "online" message come in together
    const last = this._uiAsked.get(deviceId) || 0;
    if (Date.now() - last < 3000) return;
    this._uiAsked.set(deviceId, Date.now());
    try {
      this._publish(`${this.api.householdId}/${deviceId}`, { id: makeId(8), type: 'CPE.getUiStatus', source: this.clientId });
    } catch (e) { /* not connected */ }
  }

  sendKey(deviceId, key) {
    this._publish(`${this.api.householdId}/${deviceId}`, {
      type: 'CPE.KeyEvent',
      runtimeType: 'key',
      id: makeId(8),
      source: deviceId.toLowerCase(),
      status: { w3cKey: key, eventType: 'keyDownUp' },
    });
  }

  async sendKeys(deviceId, keys, gap = 150) {
    for (let i = 0; i < keys.length; i++) {
      this.sendKey(deviceId, keys[i]);
      if (i < keys.length - 1) await sleep(gap);
    }
  }

  async setChannel(deviceId, channel, method = 'keys') {
    const box = this.getBox(deviceId);
    if (method === 'push' || !channel.number) {
      this._publish(`${this.api.householdId}/${deviceId}`, {
        id: makeId(8),
        type: 'CPE.pushToTV',
        source: { clientId: this.clientId, friendlyDeviceName: 'Homey' },
        status: {
          sourceType: 'linear', source: { channelId: channel.id }, relativePosition: 0, speed: 1,
        },
      });
      return;
    }
    if (box && box.sourceType !== 'linear') {
      this.sendKey(deviceId, 'TV');
      await sleep(1000);
    }
    await this.sendKeys(deviceId, channel.number.split(''));
  }

  playRecording(deviceId, recordingId) {
    this._publish(`${this.api.householdId}/${deviceId}`, {
      id: makeId(8),
      type: 'CPE.pushToTV',
      source: { clientId: this.clientId, friendlyDeviceName: 'Homey' },
      status: { sourceType: 'nDVR', source: { recordingId }, relativePosition: 0 },
    });
  }

  async displayMessage(deviceId, message) {
    for (let i = 0; i < 3; i++) {
      this._publish(`${this.api.householdId}/${deviceId}`, {
        id: makeId(8),
        type: 'CPE.pushToTV',
        source: { clientId: this.clientId, friendlyDeviceName: `\n\n${message}` },
        status: {
          sourceType: 'linear', source: { channelId: '1234' }, title: 'Homey', relativePosition: 0, speed: 1,
        },
      });
      if (i < 2) await sleep(3000);
    }
  }
}

module.exports = { TelenetAccount, AuthError };
