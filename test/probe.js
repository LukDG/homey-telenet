#!/usr/bin/env node
'use strict';

/**
 * Tests the Telenet connection from your PC, without Homey.
 *
 *   npm test -- <refresh token>        or put the token in token.txt and run: npm test
 *
 * Every login rotates the refresh token. The new token is written back to token.txt:
 * paste THAT one into Homey afterwards (the old one may no longer work).
 */
const fs = require('fs');
const path = require('path');
const { TelenetAccount } = require('../lib/TelenetAccount');

const tokenFile = path.join(__dirname, '..', 'token.txt');
const arg = process.argv[2];
const token = (arg || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8') : '')).trim().replace(/^"+|"+$/g, '');
if (!token) {
  console.error('Give a refresh token as argument or put it in token.txt');
  process.exit(1);
}
const LISTEN = Number(process.env.LISTEN || 30);

// Minimal stand-in for the Homey APIs the account uses.
const store = { refresh_token: token, debug_log: true };
const homey = {
  settings: {
    get: (k) => store[k],
    set: (k, v) => {
      store[k] = v;
      if (k === 'refresh_token') fs.writeFileSync(tokenFile, v);
    },
    unset: (k) => { delete store[k]; },
  },
  setInterval, clearInterval, setTimeout, clearTimeout,
};
const logger = {
  log: (...a) => console.log(...a),
  error: (...a) => console.error(...a),
  debug: (...a) => { if (process.env.DEBUG) console.log(...a); },
};

(async () => {
  const account = new TelenetAccount({ homey, logger });
  account.on('box', (id, b) => {
    console.log(`[box] ${b.name}: ${b.state}`
      + (b.sourceType ? ` | ${b.sourceType}` : '')
      + (b.channelName ? ` | ${b.channelNumber}. ${b.channelName}` : '')
      + (b.program ? ` | ${b.program}${b.episode ? ` – ${b.episode}` : ''}` : '')
      + (b.appName ? ` | app ${b.appName}` : ''));
  });
  await account.start();
  if (account.status !== 'connected') {
    console.error(`FAILED: ${account.status} ${account.lastError || ''}`);
    await account.stop();
    process.exit(1);
  }
  console.log('Household :', account.api.householdId);
  console.log('Profile   :', account.profileId, `(${account.lang})`);
  console.log('Features  :', account.entitlements.features.join(', ') || '-');
  console.log('Channels  :', account.channels.size, account.getChannelList().slice(0, 8).map((c) => `${c.number}. ${c.name}`).join(' | '));
  for (const b of account.boxes.values()) console.log('Box       :', b.id, b.name, b.platformType, b.model);
  console.log(`Listening ${LISTEN} s for MQTT status... (change channel on the box to see updates)`);
  await new Promise((r) => setTimeout(r, LISTEN * 1000));
  await account.stop();
  console.log(`\nThe rotated refresh token is in ${tokenFile}. Paste that one into Homey.`);
  process.exit(0);
})().catch((err) => {
  console.error('FAILED:', err.message);
  process.exit(1);
});
