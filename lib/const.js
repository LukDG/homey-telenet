'use strict';

// Telenet (BE) on the Liberty Global "LG Horizon" platform.
// Reference: the lghorizon Python library (github.com/Sholofly/lghorizon-python).
const PROVIDER = {
  id: 'be-nl',
  name: 'Telenet',
  apiUrl: 'https://spark-prod-be.gnp.cloud.telenet.tv',
  country: 'be',
  tokenSite: 'https://www.telenet.tv/nl/home',
};

const AUTH_ERROR_INVALID_CREDENTIALS = 97401;
const AUTH_ERROR_INVALID_TOKEN = 97402;

const RUNNING_STATES = ['ONLINE_RUNNING', 'ONLINE_STANDBY', 'OFFLINE_NETWORK_STANDBY', 'OFFLINE', 'UNKNOWN'];

// Box hardware per platform type (as reported in the customer's device list).
const PLATFORM_TYPES = {
  EOS: { manufacturer: 'Arris', model: 'DCX960' },
  EOS2: { manufacturer: 'HUMAX', model: '2008C-STB-TN' },
  HORIZON: { manufacturer: 'Arris', model: 'DCX960' },
  APOLLO: { manufacturer: 'Arris/Vantiva', model: 'VIP5002W/VIP7002W' },
};

// W3C key names understood by the box (CPE.KeyEvent), grouped for the autocomplete.
// The label key refers to locales/*.json -> keys.<id>.
const KEYS = [
  'Power', 'Standby', 'WakeUp',
  'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaRecord',
  'MediaRewind', 'MediaFastForward', 'MediaTrackNext', 'MediaTrackPrevious',
  'ChannelUp', 'ChannelDown', 'TV', 'Guide', 'MediaTopMenu', 'Info', 'ContextMenu',
  'Help', 'NextUserProfile', 'Teletext', 'Subtitle', 'AudioTrack',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape', 'Backspace',
  'Red', 'Green', 'Yellow', 'Blue',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
];

module.exports = {
  PROVIDER,
  AUTH_ERROR_INVALID_CREDENTIALS,
  AUTH_ERROR_INVALID_TOKEN,
  RUNNING_STATES,
  PLATFORM_TYPES,
  KEYS,
};
