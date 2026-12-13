# Telenet TV-box for Homey

Homey Pro app (`be.lukdg.telenet`, SDK 3) for the **Telenet TV-box**. Telenet runs on Liberty Global's
**LG Horizon** platform; the box is controlled through Telenet's cloud, not over the local network:

- **REST** (`https://spark-prod-be.gnp.cloud.telenet.tv`): login, service config, customer, channels, TV guide,
  program details, recordings
- **MQTT over WebSocket** (`mqttBroker` from the service config): live status of the boxes (`<household>/<box>/status`,
  `CPE.uiStatus`) and commands (`CPE.KeyEvent`, `CPE.pushToTV`)

Reference implementation: [lghorizon-python](https://github.com/Sholofly/lghorizon-python) and the Home Assistant
integration [lghorizon](https://github.com/Sholofly/lghorizon).

Tested with the compact Telenet TV-box IP (VIP7002W). The other LG Horizon boxes use the same platform.

## Features

- **Device:** on/off, channel up/down, play/pause, what's on (channel, program, episode), what you're watching
  (live, paused live, replay, recording, on demand, app), time slot, progress bar, "up next", cover art
  (square: cropped or with bars, or the original picture), recording space used
- **Flow triggers:** channel changed, program started, app opened, status changed, came online, went offline,
  *n* minutes before a program starts (TV guide, any channel or one channel)
- **Flow conditions:** watching a channel, status is, an app is open, a program is on now (TV guide)
- **Flow actions:** switch to a channel or channel number, switch to the channel where a program is on now,
  play a recording (a series plays its newest episode), press a key or a series of keys, record, playback control,
  show a message on the TV (experimental)
- **Dashboard widget "Telenet remote":** remote control, TV guide (now/next per channel, tap to switch) and recordings
- **Channel numbers** as on the box: your favourites in the order of your profile, or Telenet's numbering
- **App settings (tabs):** account and token, profile and channel numbering, TV guide on/off, live status per box,
  debug log (MQTT traffic optional), memory use
- 13 languages

## Login (refresh token)

Telenet does not allow a username/password login for third-party clients. The app uses the **refresh token** of the
Telenet TV website:

1. Open <https://www.telenet.tv/nl/home> in Chrome/Edge and log in.
2. F12 → *Application* → *Local storage* → `https://www.telenet.tv` → copy `flutter._WEB_SECURE_STORAGE_refreshToken`.
   If developer tools are blocked, use a bookmarklet:
   `javascript:prompt('token',localStorage.getItem('flutter._WEB_SECURE_STORAGE_refreshToken'))`
3. Paste it in the pairing screen (or in the app settings). Close the tab **without logging out**.

Every refresh **rotates** the token; the app stores the new one after each refresh and refreshes one day before it
expires. If Telenet rejects the token, the devices become unavailable; repair the device or paste a new token in the
app settings.

## Notes from testing

- **Energy mode:** a box in *eco* standby is offline and cannot be switched on from Homey. Set the energy mode to *high*.
- **MQTT keep-alive:** Telenet's broker does not answer MQTT pings and closes connections that are quiet for 5 minutes.
  The app connects with `keepalive: 0` and runs its own watchdog: after 2 quiet minutes it re-subscribes to its own
  topic (the broker answers with a SUBACK); no answer within a minute means a dead connection and a reconnect.
  Short reconnects keep the last known state (no "unavailable" flapping, no false triggers).
- **Replay position:** `relativePosition` counts from the start of the session, `prePadding` ms before the program.
- **TV guide:** `epgPackager-lite`, 6-hour segments with all channels; the app keeps only your channels, from 3 hours
  back to 18 hours ahead (a few MB). It can be switched off in the settings.
- **Cover art:** Telenet's image-service scales on request (`?w=`); the app asks for 900 px (crop) or 500 px (bars)
  and encodes the square picture as PNG (the jpeg-js encoder needs ~100 MB per call). Pictures above ~1 MP are
  passed to Homey unprocessed. Homey's app sandbox does not allow `process.memoryUsage()` (RSS); the app shows V8
  heap figures instead.

## Run and test

```bash
npm install
homey app run --remote
homey app validate --level publish
homey app install
```

Test the Telenet connection from a PC without Homey (prints boxes, channels and live status for 30 s):

```bash
npm test -- <refresh token>        # or put it in token.txt and run: npm test
DEBUG=1 LISTEN=60 npm test         # with raw MQTT traffic, listen 60 s
```

The test rotates the token too and writes the new one to `token.txt` (git-ignored): paste **that** token into Homey.

## Structure

| Path | |
|---|---|
| `lib/HttpClient.js` | https client with cookie jar (the access token comes back as a cookie) |
| `lib/HorizonApi.js` | auth (refresh), service config, REST calls |
| `lib/TelenetAccount.js` | one account: MQTT, watchdog, channels and favourites, state per box, recordings, commands |
| `lib/Epg.js` | TV guide segments, now/next, search |
| `lib/ImageTools.js` | download, square crop/fit, PNG encoding |
| `lib/Logger.js` | ring buffer log for the settings page |
| `drivers/tvbox/` | driver (pairing, flow cards) and device |
| `widgets/remote/` | dashboard widget |
| `settings/` | app settings page |
| `scripts/` | `set-version.js`, `make-artwork.py` |

Edit `.homeycompose/` and `drivers/*/driver*.compose.json`, not `app.json` (generated).

## Versions

See [VERSIONING.md](VERSIONING.md) and [CHANGELOG.md](CHANGELOG.md).

## Disclaimer

This is an unofficial community app, not made or supported by Telenet. Telenet is a trademark of Telenet.
