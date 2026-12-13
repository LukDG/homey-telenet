'use strict';

const { HttpClient, HttpError } = require('./HttpClient');
const {
  PROVIDER, AUTH_ERROR_INVALID_CREDENTIALS, AUTH_ERROR_INVALID_TOKEN,
} = require('./const');

class AuthError extends Error {
  constructor(message) {
    super(message);
    this.code = 'AUTH';
  }
}

/**
 * REST side of the LG Horizon backend (Telenet).
 * Telenet only allows the refresh-token login: the user copies a refresh token
 * from telenet.tv once; every refresh returns a new refresh token that must be stored.
 */
class HorizonApi {
  /**
   * @param {object} opts
   * @param {string} opts.refreshToken
   * @param {(token: string, expiry: number) => void} opts.onTokenRefresh  persist the rotated token
   * @param {object} opts.log  { log, error }
   */
  constructor({ refreshToken, onTokenRefresh, log }) {
    this.http = new HttpClient();
    this.refreshToken = (refreshToken || '').trim();
    this.onTokenRefresh = onTokenRefresh || (() => {});
    this.log = log || console;
    this.accessToken = null;
    this.householdId = null;
    this.username = null;
    this.tokenExpiry = 0; // refreshTokenExpiry, unix seconds
    this.accessTokenTime = 0;
    this.config = null;
    this._refreshing = null;
  }

  get host() { return PROVIDER.apiUrl; }

  isTokenExpiring() {
    if (!this.accessToken || !this.tokenExpiry) return true;
    return Date.now() / 1000 >= this.tokenExpiry - 86400;
  }

  /** Exchange the refresh token for an access token (serialised; concurrent callers share one call). */
  async refresh() {
    if (this._refreshing) return this._refreshing;
    this._refreshing = this._refresh().finally(() => { this._refreshing = null; });
    return this._refreshing;
  }

  async _refresh() {
    if (!this.refreshToken) throw new AuthError('No refresh token');
    let res;
    try {
      res = await this.http.post(`${this.host}/auth-service/v1/authorization/refresh`, { refreshToken: this.refreshToken }, {
        headers: { charset: 'utf-8' },
      });
    } catch (err) {
      if (err instanceof HttpError) {
        const code = err.body && err.body.error && err.body.error.statusCode;
        if (code === AUTH_ERROR_INVALID_TOKEN || code === AUTH_ERROR_INVALID_CREDENTIALS || err.status === 401 || err.status === 403) {
          throw new AuthError(`Refresh token rejected (${code || err.status})`);
        }
      }
      throw err;
    }
    if (!res || !res.accessToken || !res.refreshToken) throw new Error('Unexpected authorization response');
    this.householdId = res.householdId;
    this.accessToken = res.accessToken;
    this.refreshToken = res.refreshToken;
    this.username = res.username;
    this.tokenExpiry = Number(res.refreshTokenExpiry) || 0;
    this.accessTokenTime = Date.now();
    // The backend sets the ACCESSTOKEN cookie itself; set it too in case the cookie domain differs.
    this.http.setCookie('ACCESSTOKEN', this.accessToken, null);
    this.log.log(`Token refreshed (household ${this.householdId}, refresh token valid until ${new Date(this.tokenExpiry * 1000).toISOString()})`);
    try { this.onTokenRefresh(this.refreshToken, this.tokenExpiry); } catch (e) { this.log.error('onTokenRefresh failed', e); }
  }

  async get(url) {
    if (this.isTokenExpiring()) await this.refresh();
    try {
      return await this.http.get(url);
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) {
        this.log.log(`401 on ${err.url}, refreshing token`);
        await this.refresh();
        return this.http.get(url);
      }
      throw err;
    }
  }

  async getConfig() {
    if (!this.config) {
      this.config = await this.get(`${this.host}/${PROVIDER.country}/en/config-service/conf/web/backoffice.json`);
    }
    return this.config;
  }

  async serviceUrl(name) {
    const cfg = await this.getConfig();
    const svc = cfg && cfg[name];
    if (!svc || !svc.URL) throw new Error(`Service ${name} not in configuration`);
    return svc.URL;
  }

  async getMqttToken() {
    const url = await this.serviceUrl('authorizationService');
    const res = await this.get(`${url}/v1/mqtt/token`);
    return res.token;
  }

  async getMqttBrokerUrl() {
    const url = await this.serviceUrl('mqttBroker');
    // e.g. wss://obomsg.prod.be.horizon.tv:443/mqtt
    return url.startsWith('wss://') ? url : `wss://${url.replace(/^\w+:\/\//, '')}`;
  }

  async getCustomer() {
    const url = await this.serviceUrl('personalizationService');
    return this.get(`${url}/v1/customer/${this.householdId}?with=profiles%2Cdevices`);
  }

  async getEntitlements() {
    const url = await this.serviceUrl('purchaseService');
    return this.get(`${url}/v2/customers/${this.householdId}/entitlements?enableDaypass=true`);
  }

  async getChannels(cityId, lang) {
    const url = await this.serviceUrl('linearService');
    return this.get(`${url}/v2/channels?cityId=${encodeURIComponent(cityId)}&language=${lang}&productClass=Orion-DASH`);
  }

  async getReplayEvent(eventId, lang) {
    const url = await this.serviceUrl('linearService');
    return this.get(`${url}/v2/replayEvent/${encodeURIComponent(eventId)}?returnLinearContent=true&language=${lang}`);
  }

  async getRecordingDetails(customerId, recordingId, profileId, lang) {
    const url = await this.serviceUrl('recordingService');
    return this.get(`${url}/customers/${customerId}/details/single/${encodeURIComponent(recordingId)}?profileId=${profileId}&language=${lang}`);
  }

  async getVodDetails(titleId, lang, profileId, cityId) {
    const url = await this.serviceUrl('vodService');
    return this.get(`${url}/v2/detailscreen/${encodeURIComponent(titleId)}?language=${lang}&profileId=${profileId}&cityId=${cityId}`);
  }

  async getIntentImage(id) {
    try {
      const url = await this.serviceUrl('imageService');
      const body = encodeURIComponent(JSON.stringify([{ id, intents: ['detailedBackground', 'posterTile'] }]));
      const res = await this.get(`${url}/intent?jsonBody=${body}`);
      return (res && res[0] && res[0].intents && res[0].intents[0] && res[0].intents[0].url) || null;
    } catch (e) {
      return null;
    }
  }

  async getRecordings(profileId, lang) {
    const url = await this.serviceUrl('recordingService');
    return this.get(`${url}/customers/${this.householdId}/recordings?isAdult=false&offset=0&limit=100&sort=time&sortOrder=desc&profileId=${profileId}&language=${lang}`);
  }

  async getShowEpisodes(showId, channelId, profileId, lang) {
    const url = await this.serviceUrl('recordingService');
    return this.get(`${url}/customers/${this.householdId}/episodes/shows/${encodeURIComponent(showId)}?source=recording&isAdult=false&offset=0&limit=100&profileId=${profileId}&language=${lang}&channelId=${encodeURIComponent(channelId || '')}&sort=time&sortOrder=asc`);
  }

  async getRecordingQuota() {
    const url = await this.serviceUrl('recordingService');
    return this.get(`${url}/customers/${this.householdId}/quota`);
  }
}

module.exports = { HorizonApi, AuthError };
