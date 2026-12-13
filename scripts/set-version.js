#!/usr/bin/env node
'use strict';

/**
 * Sets the app version (YEAR.MMDD.N) and adds a changelog entry.
 *
 *   node scripts/set-version.js "English text" "Nederlandse tekst"
 *   node scripts/set-version.js changelog.json      (object with a text per language)
 *
 * - MMDD is month and day as one number without leading zero (27 nov = 1127, 5 jan = 105).
 * - N starts at 0 and goes up automatically for a second release on the same day.
 * - Keeps .homeycompose/app.json, app.json and package.json in sync.
 * - Adds the entry to .homeychangelog.json and rewrites CHANGELOG.md (newest first, all languages).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LANGS = ['en', 'nl', 'de', 'fr', 'it', 'sv', 'no', 'es', 'da', 'ru', 'pl', 'ko', 'ar'];
const file = (p) => path.join(ROOT, p);
const readJson = (p) => JSON.parse(fs.readFileSync(file(p), 'utf8'));
const writeJson = (p, data) => fs.writeFileSync(file(p), `${JSON.stringify(data, null, 2)}\n`);

function nextVersion(current) {
  const now = new Date();
  const year = now.getFullYear();
  const mmdd = Number(`${now.getMonth() + 1}${String(now.getDate()).padStart(2, '0')}`);
  const [cy, cm, cn] = String(current || '').split('.').map(Number);
  const n = cy === year && cm === mmdd ? cn + 1 : 0;
  return `${year}.${mmdd}.${n}`;
}

function readTexts(args) {
  if (args.length === 1 && args[0].endsWith('.json')) {
    return JSON.parse(fs.readFileSync(path.resolve(args[0]), 'utf8'));
  }
  if (!args.length) {
    console.error('Usage: node scripts/set-version.js "English" ["Nederlands"] | changelog.json');
    process.exit(1);
  }
  const texts = { en: args[0] };
  if (args[1]) texts.nl = args[1];
  return texts;
}

const texts = readTexts(process.argv.slice(2));
const missing = LANGS.filter((l) => !texts[l]);
if (missing.length) console.warn(`Note: no changelog text for ${missing.join(', ')} (English is used there in the store).`);

const compose = readJson('.homeycompose/app.json');
const version = nextVersion(compose.version);
compose.version = version;
writeJson('.homeycompose/app.json', compose);

if (fs.existsSync(file('app.json'))) {
  const app = readJson('app.json');
  app.version = version;
  writeJson('app.json', app);
}
const pkg = readJson('package.json');
pkg.version = version;
writeJson('package.json', pkg);

const changelogPath = '.homeychangelog.json';
const changelog = fs.existsSync(file(changelogPath)) ? readJson(changelogPath) : {};
const ordered = { [version]: texts, ...changelog };
writeJson(changelogPath, ordered);

let md = '# Changelog\n';
for (const [v, entry] of Object.entries(ordered)) {
  md += `\n## ${v}\n\n`;
  for (const lang of LANGS) if (entry[lang]) md += `- **${lang}**: ${entry[lang]}\n`;
}
fs.writeFileSync(file('CHANGELOG.md'), md);

console.log(`Version ${version}`);
