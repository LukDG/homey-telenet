'use strict';

function findDevice(homey, id) {
  const devices = homey.drivers.getDriver('tvbox').getDevices();
  if (!devices.length) throw new Error(homey.__('errors.no_devices'));
  return devices.find((d) => d.getData().id === id) || devices[0];
}

function recordingRow(homey, r) {
  const tz = homey.clock.getTimezone();
  const when = r.start ? new Date(r.start * 1000).toLocaleString('nl-BE', {
    weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz,
  }) : '';
  return {
    id: r.kind === 'show' ? r.id : r.playId,
    kind: r.kind,
    title: r.title,
    episode: r.episode || '',
    sub: [r.channelName, r.kind === 'show' ? `${r.count} ${homey.__('widget.episodes')}` : when].filter(Boolean).join(' · '),
    image: r.image,
    ongoing: !!r.ongoing,
  };
}

module.exports = {
  async getState({ homey, query }) {
    const device = findDevice(homey, query.device);
    const box = device.box || {};
    return {
      name: device.getName(),
      available: device.getAvailable(),
      status: device.getCapabilityValue('telenet_status') || 'unknown',
      statusLabel: homey.__(`status.${device.getCapabilityValue('telenet_status') || 'unknown'}`),
      channel: device.getCapabilityValue('speaker_artist') || '',
      program: device.getCapabilityValue('speaker_track') || '',
      source: device.getCapabilityValue('telenet_source') || '',
      playing: !!device.getCapabilityValue('speaker_playing'),
      image: device.imageUrl || box.logo || null,
      channelId: box.channelId || null,
    };
  },

  async getChannels({ homey }) {
    return homey.app.account.getChannelList().map((c) => ({ id: c.id, name: c.name, number: c.number }));
  },

  async getGuide({ homey }) {
    const tz = homey.clock.getTimezone();
    const time = (s) => new Date(s * 1000).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz });
    const now = Date.now() / 1000;
    return homey.app.account.getGuide().map(({ channel, current, next }) => ({
      id: channel.id,
      number: channel.number,
      name: channel.name,
      logo: channel.logo,
      now: current ? {
        title: current.title,
        time: `${time(current.start)} – ${time(current.end)}`,
        progress: Math.max(0, Math.min(100, Math.round(((now - current.start) / (current.end - current.start)) * 100))),
      } : null,
      next: next ? { title: next.title, time: time(next.start) } : null,
    }));
  },

  async getRecordings({ homey, query }) {
    const account = homey.app.account;
    if (!account.hasRecording) return { available: false, items: [] };
    if (query && query.refresh) await account.refreshRecordings().catch(() => {});
    else if (!account.recordings.length) await account.refreshRecordings().catch(() => {});
    return { available: true, items: account.recordings.map((r) => recordingRow(homey, r)) };
  },

  async getEpisodes({ homey, query }) {
    const episodes = await homey.app.account.getEpisodes(query.show);
    return episodes.reverse().map((r) => recordingRow(homey, r)); // newest first
  },

  async postPlay({ homey, body }) {
    const device = findDevice(homey, body.device);
    await device.playRecording(body.recording);
    return true;
  },

  async postLog({ homey, body }) {
    homey.app.logger.error('[widget]', String((body && body.message) || '').slice(0, 500));
    return true;
  },

  async postKey({ homey, body }) {
    const device = findDevice(homey, body.device);
    const key = String(body.key || '');
    if (key === 'Power') {
      await device.triggerCapabilityListener('onoff', !device.getCapabilityValue('onoff'));
    } else {
      await device.sendKeys([key]);
    }
    return true;
  },

  async postChannel({ homey, body }) {
    const device = findDevice(homey, body.device);
    await device.setChannel(body.channel);
    return true;
  },
};
