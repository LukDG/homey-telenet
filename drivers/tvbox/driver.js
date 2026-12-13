'use strict';

const Homey = require('homey');
const { KEYS } = require('../../lib/const');

const MEDIA_COMMANDS = {
  play: 'MediaPlay',
  pause: 'MediaPause',
  play_pause: 'MediaPlayPause',
  stop: 'MediaStop',
  rewind: 'MediaRewind',
  fast_forward: 'MediaFastForward',
};

class TvBoxDriver extends Homey.Driver {
  async onInit() {
    this.account = this.homey.app.account;
    this._registerFlowCards();
  }

  // ------------------------------------------------------------- flow cards

  _registerFlowCards() {
    const f = this.homey.flow;
    this.triggers = {
      channel_changed: f.getDeviceTriggerCard('channel_changed'),
      program_changed: f.getDeviceTriggerCard('program_changed'),
      app_opened: f.getDeviceTriggerCard('app_opened'),
      status_changed: f.getDeviceTriggerCard('status_changed'),
      came_online: f.getDeviceTriggerCard('came_online'),
      went_offline: f.getDeviceTriggerCard('went_offline'),
    };

    const channelAutocomplete = async (query) => this.channelAutocomplete(query);
    const keyAutocomplete = async (query) => this.keyAutocomplete(query);

    f.getConditionCard('watching_channel')
      .registerArgumentAutocompleteListener('channel', channelAutocomplete)
      .registerRunListener(async ({ device, channel }) => {
        const box = device.box;
        return !!(box && box.state === 'ONLINE_RUNNING' && box.channelId && channel && box.channelId === channel.id
          && box.sourceType !== 'app');
      });

    f.getConditionCard('status_is')
      .registerRunListener(async ({ device, status }) => device.getCapabilityValue('telenet_status') === status);

    f.getConditionCard('app_is_open')
      .registerRunListener(async ({ device }) => !!(device.box && device.box.sourceType === 'app'));

    f.getActionCard('set_channel')
      .registerArgumentAutocompleteListener('channel', channelAutocomplete)
      .registerRunListener(async ({ device, channel }) => device.setChannel(channel && channel.id));

    f.getActionCard('set_channel_number')
      .registerRunListener(async ({ device, number }) => device.setChannel(String(Math.round(number))));

    f.getActionCard('send_key')
      .registerArgumentAutocompleteListener('key', keyAutocomplete)
      .registerRunListener(async ({ device, key }) => device.sendKeys([key.id]));

    f.getActionCard('send_keys')
      .registerRunListener(async ({ device, keys }) => device.sendKeys(this.parseKeys(keys)));

    f.getActionCard('record')
      .registerRunListener(async ({ device }) => device.sendKeys(['MediaRecord']));

    f.getActionCard('media_control')
      .registerRunListener(async ({ device, command }) => device.sendKeys([MEDIA_COMMANDS[command]]));

    f.getActionCard('switch_to_program')
      .registerRunListener(async ({ device, title }) => device.switchToProgram(title));

    f.getActionCard('play_recording')
      .registerArgumentAutocompleteListener('recording', async (query) => this.recordingAutocomplete(query))
      .registerRunListener(async ({ device, recording }) => device.playRecording(recording.id));

    f.getActionCard('show_message')
      .registerRunListener(async ({ device, message }) => device.displayMessage(message));
  }

  channelAutocomplete(query) {
    const q = (query || '').trim().toLowerCase();
    return this.account.getChannelList()
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.number === q)
      .slice(0, 100)
      .map((c) => ({
        id: c.id,
        name: c.number ? `${c.number}. ${c.name}` : c.name,
        image: c.logo || undefined,
      }));
  }

  async recordingAutocomplete(query) {
    if (!this.account.recordings.length) await this.account.refreshRecordings().catch(() => {});
    const q = (query || '').trim().toLowerCase();
    const tz = this.homey.clock.getTimezone();
    const date = (s) => (s ? new Date(s * 1000).toLocaleDateString('nl-BE', { day: '2-digit', month: '2-digit', timeZone: tz }) : '');
    return this.account.recordings
      .filter((r) => !q || r.title.toLowerCase().includes(q) || (r.episode || '').toLowerCase().includes(q))
      .slice(0, 100)
      .map((r) => ({
        id: r.id,
        name: r.episode ? `${r.title} – ${r.episode}` : r.title,
        description: [r.channelName, r.kind === 'show' ? `${r.count} ${this.homey.__('widget.episodes')}` : date(r.start)]
          .filter(Boolean).join(' · '),
        image: r.image || undefined,
      }));
  }

  keyAutocomplete(query) {
    const q = (query || '').trim().toLowerCase();
    return KEYS.map((k) => ({
      id: k,
      name: this.homey.__(`keys.${k}`) || k,
      description: k,
    })).filter((k) => !q || k.name.toLowerCase().includes(q) || k.id.toLowerCase().includes(q));
  }

  /** "1, 0, Enter" / "Guide ArrowDown Enter" -> ['1','0','Enter'] ; "10" -> ['1','0'] */
  parseKeys(text) {
    const known = new Map(KEYS.map((k) => [k.toLowerCase(), k]));
    const out = [];
    for (const part of String(text || '').split(/[\s,;]+/).filter(Boolean)) {
      const k = known.get(part.toLowerCase());
      if (k) out.push(k);
      else if (/^\d+$/.test(part)) out.push(...part.split(''));
      else out.push(part); // unknown W3C key name: send as-is
    }
    if (!out.length) throw new Error(this.homey.__('errors.no_keys'));
    return out;
  }

  // ------------------------------------------------------------- pairing

  async onPair(session) {
    session.setHandler('account_status', async () => ({
      status: this.account.status,
      hasToken: this.account.hasToken,
    }));

    session.setHandler('token', async ({ token }) => this._login(token));

    session.setHandler('list_devices', async () => {
      if (this.account.status !== 'connected') throw new Error(this.homey.__('errors.not_logged_in'));
      return [...this.account.boxes.values()].map((b) => ({
        name: b.name || 'Telenet TV-box',
        data: { id: b.id },
        store: { platformType: b.platformType, model: b.model },
        settings: { zap_method: 'keys', album_art: 'crop' },
      }));
    });
  }

  async onRepair(session) {
    session.setHandler('account_status', async () => ({
      status: this.account.status,
      hasToken: this.account.hasToken,
      repair: true,
    }));
    session.setHandler('token', async ({ token }) => this._login(token));
  }

  async _login(token) {
    const t = (token || '').trim().replace(/^"|"$/g, '');
    if (t.length < 20) throw new Error(this.homey.__('errors.token_invalid'));
    // Every refresh rotates the token, so the pasted token is used once, by the account itself.
    try {
      await this.account.setToken(t);
    } catch (err) {
      this.homey.app.logger.error('Login failed', err.message);
      throw new Error(`${this.homey.__('errors.token_rejected')} (${err.message})`);
    }
    return { boxes: this.account.boxes.size };
  }
}

module.exports = TvBoxDriver;
