'use strict';

const Homey = require('homey');
const Logger = require('./lib/Logger');
const { TelenetAccount } = require('./lib/TelenetAccount');

class TelenetApp extends Homey.App {
  async onInit() {
    this.logger = new Logger(this.homey);
    this.account = new TelenetAccount({ homey: this.homey, logger: this.logger });
    this.logger.log(`Telenet TV-box app ${this.homey.manifest.version} started`);
    // Log instead of losing them: an unhandled error here would otherwise only show up as a dead widget.
    process.on('unhandledRejection', (reason) => this.logger.error('Unhandled rejection:', reason));
    this.account.start().catch((err) => this.logger.error('Start failed', err));

    this._registerGuideCards();

    try {
      this.homey.dashboards.getWidget('remote').registerSettingAutocompleteListener('device', async (query) => {
        const q = (query || '').toLowerCase();
        return this.homey.drivers.getDriver('tvbox').getDevices()
          .map((d) => ({ id: d.getData().id, name: d.getName() }))
          .filter((d) => !q || d.name.toLowerCase().includes(q));
      });
    } catch (err) {
      this.logger.error('Widget autocomplete', err.message);
    }
  }

  // ------------------------------------------------------------- TV guide flow cards

  _channelArgAutocomplete(query) {
    const q = (query || '').trim().toLowerCase();
    const all = { id: '*', name: this.homey.__('guide.all_channels') };
    const list = this.account.getChannelList()
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.number === q)
      .slice(0, 100)
      .map((c) => ({ id: c.id, name: c.number ? `${c.number}. ${c.name}` : c.name, image: c.logo || undefined }));
    return (!q || all.name.toLowerCase().includes(q)) ? [all, ...list] : list;
  }

  _registerGuideCards() {
    const f = this.homey.flow;
    const auto = async (query) => this._channelArgAutocomplete(query);
    const matches = (args, channel, event) => {
      const title = String(args.title || '').trim().toLowerCase();
      if (!title || !event.title.toLowerCase().includes(title)) return false;
      return !args.channel || args.channel.id === '*' || args.channel.id === channel.id;
    };

    this.guideTrigger = f.getTriggerCard('guide_program_starts')
      .registerArgumentAutocompleteListener('channel', auto)
      .registerRunListener(async (args, state) => matches(args, state.channel, state.event)
        && (Number(args.minutes) || 0) === state.minutes);

    f.getConditionCard('guide_is_on')
      .registerArgumentAutocompleteListener('channel', auto)
      .registerRunListener(async (args) => {
        const epg = this.account.epg;
        if (!epg) return false;
        return epg.searchNow(args.title).some((h) => matches(args, h.channel, h.event));
      });

    this.account.on('tick', (fromS, toS) => this._guideTick(fromS, toS).catch((e) => this.logger.error('[guide]', e.message)));
  }

  async _guideTick(fromS, toS) {
    const epg = this.account.epg;
    if (!epg) return;
    const argsList = await this.guideTrigger.getArgumentValues();
    if (!argsList.length) return;
    const minutesSet = new Set(argsList.map((a) => Math.max(0, Math.round(Number(a.minutes) || 0))));
    const tz = this.homey.clock.getTimezone();
    for (const minutes of minutesSet) {
      const titles = argsList.filter((a) => Math.round(Number(a.minutes) || 0) === minutes)
        .map((a) => String(a.title || '').trim().toLowerCase()).filter(Boolean);
      const hits = epg.startingBetween(fromS + minutes * 60, toS + minutes * 60)
        .filter((h) => titles.some((t) => h.event.title.toLowerCase().includes(t)));
      for (const { channel, event } of hits) {
        let episode = '';
        try {
          const ev = await this.account.api.getReplayEvent(event.id, this.account.lang);
          episode = ev.episodeName || '';
        } catch (e) { /* optional */ }
        const tokens = {
          title: event.title,
          episode,
          channel: channel.name,
          number: Number(channel.number) || 0,
          start: new Date(event.start * 1000).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz }),
        };
        this.logger.log(`[guide] ${event.title} on ${channel.name} at ${tokens.start} (${minutes} min ahead)`);
        await this.guideTrigger.trigger(tokens, { channel, event, minutes }).catch((e) => this.logger.error('[guide]', e.message));
      }
    }
  }

  async onUninit() {
    if (this.account) await this.account.stop();
  }

  // ------------------------------------------------------------- settings page API

  getStatus() {
    const a = this.account;
    const expiry = this.homey.settings.get('refresh_token_expiry');
    return {
      status: a.status,
      error: a.lastError,
      hasToken: a.hasToken,
      householdId: a.api ? a.api.householdId : null,
      username: a.api ? a.api.username : null,
      tokenExpiry: expiry ? new Date(expiry * 1000).toISOString() : null,
      channels: a.channels.size,
      profiles: a.profiles,
      profileId: a.profileId,
      numbering: a.numbering,
      numberingSetting: this.homey.settings.get('channel_numbering') || 'favorites',
      guide: a.epg ? { count: a.epg.count, until: a.epg.until ? new Date(a.epg.until * 1000).toISOString() : null } : null,
      epgEnabled: this.homey.settings.get('epg_enabled') !== false,
      memory: TelenetAccount.memory(),
      recording: a.hasRecording,
      quota: a.quota,
      recordings: a.hasRecording ? a.recordings.length : null,
      boxes: [...a.boxes.values()].map((b) => ({
        id: b.id,
        name: b.name,
        model: b.model,
        platformType: b.platformType,
        state: b.state,
        sourceType: b.sourceType,
        channel: b.channelName,
        channelNumber: b.channelNumber,
        program: b.program,
        episode: b.episode,
        appName: b.appName,
        updatedAt: b.updatedAt ? new Date(b.updatedAt).toISOString() : null,
      })),
    };
  }

  async setToken(token) {
    if (!token || token.trim().length < 20) throw new Error(this.homey.__('errors.token_invalid'));
    await this.account.setToken(token);
    return this.getStatus();
  }

  /** Profile or channel numbering changed in the settings: reload the account. */
  async reload({ profileId, numbering, epgEnabled } = {}) {
    if (epgEnabled !== undefined) this.homey.settings.set('epg_enabled', !!epgEnabled);
    if (profileId !== undefined) this.homey.settings.set('profile_id', profileId || null);
    if (numbering !== undefined) this.homey.settings.set('channel_numbering', numbering);
    await this.account.start();
    return this.getStatus();
  }

  async logout() {
    await this.account.logout();
    return this.getStatus();
  }
}

module.exports = TelenetApp;
