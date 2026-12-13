# Versions and releases

## Scheme: `YEAR.MMDD.N`

- `MMDD` is month and day as **one number without a leading zero** (27 Nov = `1127`, 5 Jan = `105`),
  because semver does not allow leading zeros.
- `N` is the counter for that day and starts at 0.
- Examples: `2026.1127.0`, `2026.1127.1`, `2027.105.0`.
- One version per published upload; never publish the same version twice.

## Changelog

`.homeychangelog.json` holds a short end-user text per version (one or two sentences, what the user notices) in all
13 languages. `CHANGELOG.md` is generated from it (newest first). No changelog in `README.txt`.

## Release steps

1. Test with `homey app run --remote`
2. `node scripts/set-version.js "English text" "Nederlandse tekst"`
   or `node scripts/set-version.js changelog.json` (an object with a text per language)
3. `homey app validate --level publish`
4. `homey app publish`, then request certification in the developer tools
