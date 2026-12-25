# SkinForge MLBB — live catalog source

This public repository hosts the catalog that the **SkinForge MLBB** Android app
checks when you tap **Check for latest skins**.

## App endpoint

```text
https://raw.githubusercontent.com/Light742/skinforge-catalog/main/catalog.json
```

The app merges this file into its bundled catalog. Existing heroes/skins keep
their IDs and working URLs; new heroes/skins are added and marked **Latest**.

## What is in the catalog

- **Base:** Lumina / Yuyu community catalog snapshot (132 heroes, 1,099 skins).
- **Latest additions:** DrakeGFX roster, pack-source and release data
  (<https://github.com/Pandee69420/DrakeGFX>, GPL-3.0), merged in by
  `tools/build-latest-catalog.mjs`.
- **Current counts:** see `counts` at the top of `catalog.json`.
- New skins from community sources are linked to the source page (GitHub or
  sfile.co). The app resolves sfile.co links on-device when it downloads a pack.
- Skins that exist in MLBB but do not yet have a published community pack are
  included as **catalog-only** entries (`urlKind: "none"`), with artwork shown.

## Automatic updates

`.github/workflows/update-catalog.yml` runs daily (and can be run manually). It
fetches the current DrakeGFX data and merges any new content into
`catalog.json`. No secrets are required.

Manual rebuild:

```bash
node tools/build-latest-catalog.mjs --base catalog.json --out catalog.json
```

`test-catalog.json` is a fixture used to test the app's update-check UI; it is
not the production catalog.

## Credits

- Yuyu / Lumina community catalog (`luminadata-v2.pages.dev`)
- DrakeGFX (<https://github.com/Pandee69420/DrakeGFX>) for latest hero/skin
  roster, artwork links and pack sources
- Community pack uploaders (credited in each source URL / pack metadata)

Mobile Legends: Bang Bang and its assets belong to Moonton. This is an
unofficial fan catalog and is not affiliated with or endorsed by Moonton.
