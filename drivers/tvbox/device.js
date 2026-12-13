'use strict';

const fs = require('fs');
const path = require('path');
const Homey = require('homey');
const { squarePng, placeholderPng } = require('../../lib/ImageTools');

const STATUS_MAP = {
  ONLINE_RUNNING: 'running',
  ONLINE_STANDBY: 'standby',
  OFFLINE_NETWORK_STANDBY: 'network_standby',
  OFFLINE: 'offline',
  UNKNOWN: 'unknown',
};
const ONLINE = ['running', 'standby'];

class TvBoxDevice extends Homey.Device {
  async onInit() {
    this.account = this.homey.app.account;
    this.deviceId = this.getData().id;
    this.prev = null;
    this.image = null;
    this.imageUrl = null;

    await this._ensureCapabilities();

    this.registerCapabilityListener('onoff', (value) => this._setPower(value));
    this.registerCapabilityListener('channel_up', () => this.sendKeys(['ChannelUp']));
    this.registerCapabilityListener('channel_down', () => this.sendKeys(['ChannelDown']));
    this.registerCapabilityListener('speaker_playing', (value) => this.sendKeys([value ? 'MediaPlay' : 'MediaPause']));

    this._onBox = (id, box) => { if (id === this.deviceId) this._apply(box).catch((e) => this.error(e)); };
    this._onAccount = () => this._applyAccount().catch((e) => this.error(e));
    this.account.on('box', this._onBox);
    this.account.on('account', this._onAccount);

    await this._applyAccount();
    if (this.box) await this._apply(this.box);

    // Keep the progress bar moving between status messages.
    this._playheadTimer = this.homey.setInterval(() => {
      const box = this.box;
      if (box && box.state === 'ONLINE_RUNNING' && box.sourceType && box.sourceType !== 'app') {
        this._applyGuide(box).catch(() => {});
      }
    }, 10000);
  }

  async onUninit() { this._detach(); }

  async onDeleted() {
    this._detach();
    for (const slot of ['a', 'b']) {
      fs.promises.unlink(path.join('/userdata', `art-${this.getData().id.replace(/[^\w-]/g, '_')}-${slot}.png`)).catch(() => {});
    }
  }

  _detach() {
    if (this._playheadTimer) this.homey.clearInterval(this._playheadTimer);
    if (this._offTimer) this.homey.clearTimeout(this._offTimer);
    this.account.removeListener('box', this._onBox);
    this.account.removeListener('account', this._onAccount);
  }

  get box() { return this.account.getBox(this.deviceId); }

  async _ensureCapabilities() {
    const wanted = ['onoff', 'telenet_status', 'speaker_track', 'speaker_artist', 'telenet_source',
      'telenet_time', 'telenet_progress', 'telenet_next', 'speaker_playing', 'speaker_position', 'speaker_duration',
      'channel_up', 'channel_down'];
    for (const cap of wanted) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(this.error);
    }
  }

  // ------------------------------------------------------------- state

  async _applyAccount() {
    const { status } = this.account;
    if (status === 'auth_failed') {
      await this.setUnavailable(this.homey.__('device.auth_failed'));
    } else if (status === 'idle') {
      await this.setUnavailable(this.homey.__('device.not_logged_in'));
    } else if (status === 'connected') {
      if (!this.box) await this.setUnavailable(this.homey.__('device.not_in_account'));
      else await this.setAvailable();
    } else if (status === 'error') {
      await this.setUnavailable(this.homey.__('device.no_connection'));
    }
    if (status === 'connected' && this.account.hasRecording && this.account.quota
      && !this.hasCapability('telenet_recording_used')) {
      await this.addCapability('telenet_recording_used').catch(this.error);
    }
  }

  async _apply(box) {
    if (!box) return;
    if (this.account.status === 'connected' && !this.getAvailable()) await this.setAvailable();

    const status = STATUS_MAP[box.state] || 'unknown';
    // A box that goes to standby and wakes again within a few seconds (for example the inactivity
    // prompt answered right away) is not reported as "off": see the setting standby_delay.
    if (this._holdOff(status)) return;
    const running = status === 'running';
    const inApp = box.sourceType === 'app';
    const program = running ? (box.episode && box.program ? `${box.program} – ${box.episode}` : box.program) : null;
    const channel = running && !inApp ? (box.channelName || null) : null;
    const source = running && box.sourceType ? this.homey.__(`source.${box.sourceType}`) || box.sourceType : null;

    await this._set('onoff', running);
    await this._set('telenet_status', status);
    await this._set('speaker_track', program || (inApp ? box.appName : null) || '');
    await this._set('speaker_artist', channel ? (box.channelNumber ? `${box.channelNumber}. ${channel}` : channel) : '');
    await this._set('telenet_source', source || '');
    await this._set('speaker_playing', running && box.speed !== 0);
    await this._applyGuide(running && !inApp ? box : null);
    if (this.hasCapability('telenet_recording_used') && this.account.quota) {
      await this._set('telenet_recording_used', this.account.quota.percent);
    }

    if (status === 'network_standby') await this.setWarning(this.homey.__('device.eco_mode')).catch(() => {});
    else await this.unsetWarning().catch(() => {});

    const isLogo = box.sourceType === 'app' || (box.image && box.image === box.logo);
    // Only once the box has said what it shows: right after "on" there is no picture yet, and a
    // placeholder there would just flash by before the real one.
    const known = running && !!box.sourceType;
    this._updateImage(known ? box.image : null, isLogo ? 'logo' : 'picture', known); // not awaited: may take a moment
    this._fireTriggers(status, box);
  }

  /** True while a switch from "running" to off is held back for standby_delay seconds. */
  _holdOff(status) {
    const raw = this.getSetting('standby_delay');
    const delay = raw === null || raw === undefined ? 5 : Math.max(0, Number(raw) || 0);
    const goingOff = status !== 'running' && status !== 'unknown';
    if (goingOff && delay > 0 && !this._offConfirmed && this.prev && this.prev.status === 'running') {
      if (!this._offTimer) {
        this._offSince = Date.now();
        this._offTimer = this.homey.setTimeout(() => {
          this._offTimer = null;
          this._offConfirmed = true;
          this._apply(this.box)
            .catch((e) => this.error(e))
            .finally(() => { this._offConfirmed = false; });
        }, delay * 1000);
      }
      return true;
    }
    if (this._offTimer) {
      this.homey.clearTimeout(this._offTimer);
      this._offTimer = null;
      if (status === 'running') {
        const s = ((Date.now() - this._offSince) / 1000).toFixed(1);
        this.homey.app.logger.log(`[${this.getName()}] short standby (${s} s) not reported`);
      }
    }
    return false;
  }

  _time(unixS) {
    if (!unixS) return '';
    return new Date(unixS * 1000).toLocaleTimeString('nl-BE', {
      hour: '2-digit', minute: '2-digit', hour12: false, timeZone: this.homey.clock.getTimezone(),
    });
  }

  /**
   * Where are we in the program (seconds)?
   * Live TV: the wall clock against the program's start. Paused live, replay, recordings and on demand:
   * the position the box reported, moved on by the time since then at the playback speed.
   */
  _playhead(box, start, end) {
    if (!box) return { position: null, duration: null };
    const duration = start && end && end > start ? end - start : (box.duration || null);
    if (!duration) return { position: null, duration: null };
    let position = null;
    if (box.sourceType === 'linear' && start) {
      position = Date.now() / 1000 - start;
    } else if (box.position != null && box.positionAt) {
      const speed = box.speed != null ? Number(box.speed) : 1;
      position = box.position + ((Date.now() - box.positionAt) / 1000) * speed;
    }
    if (position != null) position = Math.max(0, Math.min(duration, position));
    return { position, duration };
  }

  /** Time slot, progress and what's next, from the program itself and the TV guide. */
  async _applyGuide(box) {
    let start = box && box.startTime;
    let end = box && box.endTime;
    let next = null;
    const epg = this.account.epg;
    if (box && box.channelId && epg && ['linear', 'reviewBuffer'].includes(box.sourceType)) {
      const nn = epg.nowNext(box.channelId);
      if (!start && nn.current) { start = nn.current.start; end = nn.current.end; }
      next = nn.next;
    }
    const { position, duration } = this._playhead(box, start, end);
    const progress = position != null && duration ? Math.max(0, Math.min(100, Math.round((position / duration) * 100))) : null;
    await this._set('telenet_time', box && start && end ? `${this._time(start)} – ${this._time(end)}` : '');
    await this._set('telenet_progress', progress);
    await this._set('speaker_duration', duration != null ? Math.round(duration) : null);
    await this._set('speaker_position', position != null ? Math.round(position) : null);
    await this._set('telenet_next', next ? `${this._time(next.start)} ${next.title}` : '');
  }

  async _set(cap, value) {
    if (!this.hasCapability(cap)) return;
    if (this.getCapabilityValue(cap) === value) return;
    await this.setCapabilityValue(cap, value).catch((e) => this.error(cap, e.message));
  }

  /**
   * Homey shows album art as a square. TV stills are 16:9 and logos have all kinds of shapes,
   * so the picture is downloaded and made square here (crop or fit) instead of letting Homey squeeze it.
   */
  async _updateImage(url, kind = 'picture', running = true) {
    let safe = null;
    if (url && /^https?:\/\//.test(url)) safe = url;
    else if (url && url.startsWith('//')) safe = `https:${url}`;
    this.imageUrl = safe;
    this._imageKind = kind;
    if (!safe && !running) return; // box off: keep the last picture
    const setting = this.getSetting('album_art') || 'crop';
    const mode = kind === 'logo' ? 'logo' : setting;
    const key = safe ? `${safe}|${setting === 'original' ? 'original' : mode}` : 'placeholder';
    if (key === this._imageKey) return;
    this._imageKey = key;
    if (setting === 'original' && safe && /^https:/.test(safe)) {
      // the picture as Telenet serves it: nothing is downloaded or processed on the Homey
      await this._setArtUrl(safe);
      return;
    }
    let buf;
    let dims = '';
    if (safe) {
      try {
        const res = await squarePng(this._sized(safe, mode), { size: 500, mode });
        buf = res.data;
        dims = res.width ? ` ${res.width}x${res.height}` : '';
      } catch (e) {
        this.homey.app.logger.error(`[art] ${safe.split('?')[0]}: ${e.message}`);
        if (e.code === 'TOO_LARGE' && /^https:/.test(safe)) {
          // too big to process on the Homey: hand the address to Homey as is (shown squeezed, but no RAM spent)
          if (this._imageKey !== key) return;
          await this._setArtUrl(safe);
          return;
        }
      }
    } else if (url) {
      this.homey.app.logger.error(`[art] unusable image path: ${url}`);
    }
    if (this._imageKey !== key) return; // a newer picture is already on its way
    // No (usable) picture, e.g. an app without logo: show a neutral picture instead of the previous channel.
    const out = buf || placeholderPng(500);
    try {
      // Written to /userdata and served with setPath: more dependable than a stream for Homey's media view.
      // Alternate between two files so Homey never reads a half-written picture and sees a new path each time.
      this._artSlot = this._artSlot === 'a' ? 'b' : 'a';
      const file = path.join('/userdata', `art-${this.getData().id.replace(/[^\w-]/g, '_')}-${this._artSlot}.png`);
      await fs.promises.writeFile(file, out);
      if (!this.image) {
        this.image = await this.homey.images.createImage();
        await this.setAlbumArtImage(this.image);
      }
      this.image.setPath(file);
      await this.image.update();
      this.homey.app.logger.log(`[art] ${safe ? `${mode} ${safe.split('?')[0].split('/').pop()}${dims}` : 'placeholder'} (${out.length} bytes, heap ${this.account.constructor.memory().heapUsed} MB)`);
    } catch (e) {
      this.error('album art', e.message);
      this.homey.app.logger.error(`[art] update failed: ${e.message}`);
    }
  }

  /**
   * Telenet's image-service scales on request (?w=): ask for no more than a 500 px square needs,
   * instead of the 1920x1080 original. A 16:9 picture cropped to a 500 px square needs ~900 px width.
   */
  _sized(url, mode) {
    if (!/\/image-service\//.test(url) || /[?&]w=\d+/.test(url)) return url;
    const w = mode === 'crop' ? 900 : 500;
    return `${url}${url.includes('?') ? '&' : '?'}w=${w}`;
  }

  async _setArtUrl(url) {
    try {
      if (!this.image) {
        this.image = await this.homey.images.createImage();
        await this.setAlbumArtImage(this.image);
      }
      this.image.setUrl(url);
      await this.image.update();
    } catch (e) {
      this.homey.app.logger.error(`[art] update failed: ${e.message}`);
    }
  }

  async onSettings({ changedKeys }) {
    if (changedKeys.includes('album_art') && this.imageUrl) {
      this._imageKey = null;
      this.homey.setTimeout(() => this._updateImage(this.imageUrl, this._imageKind, true), 200);
    }
  }

  _fireTriggers(status, box) {
    const now = {
      status,
      channelId: box.sourceType === 'app' ? null : box.channelId,
      program: box.program,
      eventId: box.eventId,
      appName: box.sourceType === 'app' ? box.appName : null,
    };
    const prev = this.prev;
    this.prev = now;
    if (!prev) return; // first state after start: nothing changed yet
    const d = this.driver.triggers;

    if (prev.status !== status && status !== 'unknown' && prev.status !== 'unknown') {
      d.status_changed.trigger(this, { status: this.homey.__(`status.${status}`) }).catch(this.error);
      // 'unknown' (app start, connection lost) is not "offline": only a real offline -> online counts
      if (['offline', 'network_standby'].includes(prev.status) && ONLINE.includes(status)) d.came_online.trigger(this).catch(this.error);
      if (ONLINE.includes(prev.status) && !ONLINE.includes(status) && status !== 'unknown') d.went_offline.trigger(this).catch(this.error);
    }
    if (status !== 'running') return;
    if (now.channelId && now.channelId !== prev.channelId) {
      d.channel_changed.trigger(this, {
        channel: box.channelName || '',
        number: Number(box.channelNumber) || 0,
        program: box.program || '',
      }).catch(this.error);
    }
    if (now.program && (now.program !== prev.program || now.eventId !== prev.eventId) && !now.appName) {
      d.program_changed.trigger(this, {
        program: box.program || '',
        episode: box.episode || '',
        channel: box.channelName || '',
      }).catch(this.error);
    }
    if (now.appName && now.appName !== prev.appName) {
      d.app_opened.trigger(this, { app: now.appName }).catch(this.error);
    }
  }

  // ------------------------------------------------------------- commands

  _assertRunning() {
    if (this.account.status !== 'connected') throw new Error(this.homey.__('device.no_connection'));
    const box = this.box;
    if (!box) throw new Error(this.homey.__('device.not_in_account'));
    if (box.state === 'OFFLINE_NETWORK_STANDBY') throw new Error(this.homey.__('device.eco_mode'));
    if (box.state === 'OFFLINE') throw new Error(this.homey.__('device.offline'));
    return box;
  }

  async _setPower(on) {
    const box = this._assertRunning();
    const running = box.state === 'ONLINE_RUNNING';
    if (on === running) return;
    this.account.sendKey(this.deviceId, 'Power');
  }

  async sendKeys(keys) {
    this._assertRunning();
    await this.account.sendKeys(this.deviceId, keys);
  }

  async setChannel(query) {
    this._assertRunning();
    const channel = this.account.findChannel(query);
    if (!channel) throw new Error(this.homey.__('errors.channel_not_found', { channel: query }));
    if (this.box.state === 'ONLINE_STANDBY') {
      this.account.sendKey(this.deviceId, 'Power');
      await new Promise((r) => this.homey.setTimeout(r, 4000));
    }
    await this.account.setChannel(this.deviceId, channel, this.getSetting('zap_method') || 'keys');
  }

  async switchToProgram(title) {
    this._assertRunning();
    if (!this.account.epg) throw new Error(this.homey.__('errors.guide_off'));
    const hits = this.account.epg.searchNow(title);
    if (!hits.length) throw new Error(this.homey.__('errors.program_not_found', { title }));
    await this.setChannel(hits[0].channel.id);
    return hits[0];
  }

  async playRecording(id) {
    this._assertRunning();
    const rec = await this.account.resolvePlayable(id);
    if (!rec || !rec.playId) throw new Error(this.homey.__('errors.recording_not_found'));
    if (this.box.state === 'ONLINE_STANDBY') {
      this.account.sendKey(this.deviceId, 'Power');
      await new Promise((r) => this.homey.setTimeout(r, 4000));
    }
    this.account.playRecording(this.deviceId, rec.playId);
    return rec;
  }

  async displayMessage(message) {
    this._assertRunning();
    await this.account.displayMessage(this.deviceId, String(message || '').slice(0, 120));
  }
}

module.exports = TvBoxDevice;
