#!/usr/bin/env node
/**
 * Builds the live SkinForge catalog by adding missing MLBB heroes, skins and
 * every usable community pack source from DrakeGFX's public data.
 *
 * Data sources:
 *   https://github.com/Pandee69420/DrakeGFX
 *     app/src/main/assets/roster/heroes.json
 *     app/src/main/assets/sources.json
 *     tools/skin_releases.json
 *   hero-codenames.json  (in-game hero identifiers; derived from the MLBB wiki)
 *   dead-urls.json       (known dead primary URLs, skipped in favour of fallbacks)
 *
 * The merge is incremental and idempotent. Existing heroes/skins keep their
 * IDs and working download URLs. Every target skin gets up to all of its
 * default-base sources: one primary plus alternates the app can try when a
 * link or pack is broken. A dead primary with no usable fallback is demoted to
 * catalog-only instead of being advertised as a working pack.
 *
 * Usage:
 *   node build-latest-catalog.mjs --base catalog.json --out catalog.json
 *   node build-latest-catalog.mjs --base app/src/main/assets/catalog.json \
 *        --drake-root ../DrakeGFX --out catalog.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DRAKE_RAW = 'https://raw.githubusercontent.com/Pandee69420/DrakeGFX/master';
const DRAKE_ASSETS = 'https://raw.githubusercontent.com/Pandee69420/DrakeGFX/master/app/src/main/assets';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function firstExisting(paths) {
  for (const p of paths) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

const BASE = arg('base', 'catalog.json');
const OUT = arg('out', 'catalog.json');
const DRAKE_ROOT = arg('drake-root');
const CODENAMES_PATH = arg('codenames', firstExisting([
  path.join(SCRIPT_DIR, 'hero-codenames.json'),
  path.join(SCRIPT_DIR, '..', 'hero-codenames.json'),
  path.join(SCRIPT_DIR, '..', 'catalog-tools', 'hero-codenames.json'),
  path.join(process.cwd(), 'hero-codenames.json'),
]));
const DEAD_URLS_PATH = arg('dead-urls', firstExisting([
  path.join(SCRIPT_DIR, 'dead-urls.json'),
  path.join(SCRIPT_DIR, '..', 'dead-urls.json'),
  path.join(SCRIPT_DIR, '..', 'catalog-tools', 'dead-urls.json'),
  path.join(process.cwd(), 'dead-urls.json'),
]));

async function readJson(source) {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    let last;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(source, { headers: { 'User-Agent': 'SkinForge-catalog-builder/2.0' } });
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${source}`);
        return JSON.parse(await res.text());
      } catch (e) {
        last = e;
        if (attempt < 3) await new Promise(r => setTimeout(r, 1500 * attempt));
      }
    }
    throw last;
  }
  return JSON.parse(fs.readFileSync(source, 'utf8'));
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function drakeImage(filename) {
  if (!filename) return '';
  return `${DRAKE_ASSETS}/roster/${String(filename).split('/').map(encodeURIComponent).join('/')}`;
}

function normalizeLabel(label) {
  const l = String(label || '').trim();
  if (!l) return '';
  return l.replace(/^StarLight$/i, 'Starlight').replace(/\s*·\s*Announced$/i, '').trim();
}

function tierFor(label, isDefault) {
  const l = normalizeLabel(label);
  if (!l) return isDefault ? 'Default Skin' : 'Basic Skin';
  const special = {
    'Basic': 'Basic Skin',
    'Common': 'Basic Skin',
    'Starlight': 'Starlight Skin',
    'Avatar': 'Avatar Skin',
    'S43': 'Seasonal Skin',
    'S43 First Recharge': 'First Recharge Skin',
  };
  if (special[l]) return special[l];
  return /skin$/i.test(l) ? l : `${l} Skin`;
}

function laneFor(lanes) {
  const l = (lanes || []).join(' ').toLowerCase();
  if (l.includes('gold')) return 'Gold Lane';
  if (l.includes('exp')) return 'Exp Lane';
  if (l.includes('mid')) return 'Mid Lane';
  if (l.includes('roam')) return 'Roam';
  if (l.includes('jungle')) return 'Jungle';
  return (lanes || []).join(' / ') || 'Flex';
}

// Hosts the app knows how to download from: GitHub raw/releases directly, and
// sfile pages via the in-app two-step resolver.
const PACK_HOSTS = new Set([
  'github.com', 'raw.githubusercontent.com',
  'sfile.co', 'www.sfile.co', 'sfile.mobi', 'www.sfile.mobi',
]);

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function isSupportedPackUrl(url) {
  return typeof url === 'string' && url.startsWith('https://') && PACK_HOSTS.has(hostOf(url));
}

function sourceRank(url) {
  const h = hostOf(url);
  return (h === 'github.com' || h === 'raw.githubusercontent.com') ? 0 : 1;
}

/** Every usable source in DrakeGFX's source list, stable GitHub links first. */
function usableSources(list, deadUrls) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const url = typeof item?.url === 'string' ? item.url.trim() : '';
    if (!isSupportedPackUrl(url) || deadUrls.has(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, name: String(item.name || item.uploader || '').trim() });
  }
  return out.sort((a, b) => sourceRank(a.url) - sourceRank(b.url) || a.url.localeCompare(b.url));
}

function isInjectable(skin) {
  if (!skin || skin.urlKind !== 'default') return false;
  const url = String(skin.url || '');
  if (!url.startsWith('http')) return false;
  const ext = url.split('?')[0].split('#')[0].toLowerCase().split('.').pop();
  if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) return false;
  const group = skin.tier && skin.tier.toLowerCase().includes('default') ? 'Default' : 'Other';
  return skin.packRole === 'target' || (skin.packRole === 'backup' && group === 'Default');
}

const base = await readJson(BASE);
if (!Array.isArray(base.heroes)) throw new Error('Base catalog has no heroes array');

const deadUrls = new Set(DEAD_URLS_PATH ? (await readJson(DEAD_URLS_PATH) || []) : []);
const codenameMap = CODENAMES_PATH ? (await readJson(CODENAMES_PATH) || {}) : {};
const codenameByNorm = new Map(Object.entries(codenameMap).map(([name, code]) => [norm(name), code]));

let heroesJson, sourcesJson, releasesJson;
if (DRAKE_ROOT) {
  const root = path.resolve(DRAKE_ROOT);
  heroesJson = await readJson(path.join(root, 'app/src/main/assets/roster/heroes.json'));
  sourcesJson = await readJson(path.join(root, 'app/src/main/assets/sources.json'));
  releasesJson = await readJson(path.join(root, 'tools/skin_releases.json'));
} else {
  heroesJson = await readJson(`${DRAKE_RAW}/app/src/main/assets/roster/heroes.json`);
  sourcesJson = await readJson(`${DRAKE_RAW}/app/src/main/assets/sources.json`);
  releasesJson = await readJson(`${DRAKE_RAW}/tools/skin_releases.json`);
}

const outHeroes = base.heroes.map(h => ({
  ...h,
  codename: h.codename || codenameMap[h.name] || codenameByNorm.get(norm(h.name)) || '',
  skins: (h.skins || []).map(s => ({
    ...s,
    flags: [...(s.flags || [])],
    alternates: Array.isArray(s.alternates) ? [...s.alternates] : [],
  })),
}));
const heroByName = new Map(outHeroes.map(h => [norm(h.name), h]));
const usedHeroIds = new Set(outHeroes.map(h => h.id));
let nextHeroId = Math.max(0, ...usedHeroIds) + 1;

const releaseKeys = new Set(
  (releasesJson || []).map(r => `${norm(r.hero)}:${norm(r.name)}`)
);

const addedSkins = [];
const addedHeroes = [];
const filledUrls = [];
const replacedPrimaries = [];
const clearedUnavailable = [];
const latestTagged = [];
let newSourceCount = 0;
let altSourceCount = 0;

for (const dh of heroesJson) {
  const heroKey = norm(dh.name);
  let hero = heroByName.get(heroKey);
  const isNewHero = !hero;
  if (isNewHero) {
    while (usedHeroIds.has(nextHeroId)) nextHeroId++;
    hero = {
      id: nextHeroId++,
      name: dh.name,
      role: (dh.roles || []).join(' '),
      lane: laneFor(dh.lanes),
      portrait: drakeImage(dh.banner),
      skins: [],
      codename: codenameMap[dh.name] || codenameByNorm.get(heroKey) || '',
    };
    usedHeroIds.add(hero.id);
    outHeroes.push(hero);
    heroByName.set(heroKey, hero);
    addedHeroes.push({ id: hero.id, name: hero.name, slug: dh.slug });
  } else if (!hero.codename) {
    hero.codename = codenameMap[hero.name] || codenameByNorm.get(heroKey) || '';
  }

  const defaultDrakeSkin = (dh.skins || [])[0];
  for (const ds of dh.skins || []) {
    let skin = hero.skins.find(s => norm(s.name) === norm(ds.name));
    const releaseKey = `${norm(dh.slug)}:${norm(ds.name)}`;
    const isLatest = releaseKeys.has(releaseKey) || isNewHero;
    const pairingKey = `${dh.slug}:${defaultDrakeSkin?.id}:${ds.id}`;
    const allSources = usableSources(sourcesJson[pairingKey], deadUrls);

    if (!skin) {
      const maxId = Math.max(0, ...hero.skins.map(s => Number(s.id) || 0));
      const id = maxId + 1;
      const flags = [];
      if (isLatest) flags.push('latest');
      if (String(ds.label || '').toLowerCase().includes('announced')) flags.push('announced');
      const primary = allSources[0]?.url || '';
      skin = {
        id,
        name: ds.name,
        tier: tierFor(ds.label, ds.id === defaultDrakeSkin?.id),
        image: drakeImage(ds.image),
        url: primary,
        urlKind: primary ? 'default' : 'none',
        packRole: primary ? 'target' : '',
        flags,
        alternates: allSources.slice(1).map(s => s.url),
      };
      hero.skins.push(skin);
      addedSkins.push({
        hero: hero.name,
        skin: skin.name,
        tier: skin.tier,
        injectable: !!primary,
        url: skin.url,
        alternates: skin.alternates.length,
        latest: isLatest,
      });
      if (primary) {
        newSourceCount++;
        altSourceCount += skin.alternates.length;
      }
    } else {
      const currentUrl = String(skin.url || '').trim();
      const isTarget = skin.packRole === 'target' || skin.packRole === '';
      let primaryUsable = isSupportedPackUrl(currentUrl) && !deadUrls.has(currentUrl);
      let alternateUrls = [];

      if (isTarget) {
        if (primaryUsable) {
          // Keep the known primary; attach every other working source as a fallback.
          alternateUrls = allSources.map(s => s.url).filter(u => u !== currentUrl);
        } else if (allSources.length > 0) {
          // The old link was an image, dead or on an unsupported host.
          const replacement = allSources[0].url;
          if (currentUrl) replacedPrimaries.push({ hero: hero.name, skin: skin.name, from: currentUrl, to: replacement });
          skin.url = replacement;
          skin.urlKind = 'default';
          skin.packRole = 'target';
          alternateUrls = allSources.slice(1).map(s => s.url);
          newSourceCount++;
        } else if (currentUrl) {
          // Dead link with no fallback: don't advertise a pack that cannot be fetched.
          clearedUnavailable.push({ hero: hero.name, skin: skin.name, url: currentUrl });
          skin.url = '';
          skin.urlKind = 'none';
          skin.packRole = '';
          skin.flags = [...new Set([...(skin.flags || []), 'source-offline'])];
        }
      } else if (!currentUrl && allSources.length > 0) {
        // Catalog-only entry that now has a default-base target source.
        skin.url = allSources[0].url;
        skin.urlKind = 'default';
        skin.packRole = 'target';
        alternateUrls = allSources.slice(1).map(s => s.url);
        newSourceCount++;
        filledUrls.push({ hero: hero.name, skin: skin.name });
      } else if (!isTarget && skin.urlKind === 'default' && !primaryUsable) {
        // A default-skin backup whose only link died: use a working default-base
        // target source if one exists, otherwise stop advertising it as ready.
        if (allSources.length > 0) {
          const replacement = allSources[0].url;
          if (currentUrl) replacedPrimaries.push({ hero: hero.name, skin: skin.name, from: currentUrl, to: replacement });
          skin.url = replacement;
          skin.urlKind = 'default';
          skin.packRole = 'target';
          alternateUrls = allSources.slice(1).map(s => s.url);
          newSourceCount++;
        } else if (currentUrl) {
          clearedUnavailable.push({ hero: hero.name, skin: skin.name, url: currentUrl });
          skin.url = '';
          skin.urlKind = 'none';
          skin.packRole = '';
          skin.flags = [...new Set([...(skin.flags || []), 'source-offline'])];
        }
      }

      if (skin.url) skin.flags = (skin.flags || []).filter(f => f !== 'source-offline');
      skin.alternates = [...new Set(alternateUrls.filter(u => u && u !== skin.url))];
      altSourceCount += skin.alternates.length;
      if (!skin.image && ds.image) skin.image = drakeImage(ds.image);
      if (isLatest && !skin.flags.includes('latest')) {
        skin.flags.push('latest');
        latestTagged.push({ hero: hero.name, skin: skin.name });
      }
    }
  }
}

outHeroes.sort((a, b) => a.name.localeCompare(b.name, 'en'));

const allSkins = outHeroes.flatMap(h => h.skins.map(s => ({ ...s, heroName: h.name, heroId: h.id, heroTier: h.role })));
const injectable = allSkins.filter(isInjectable).length;
const latest = allSkins.filter(s => (s.flags || []).includes('latest')).length;
const withAlternates = allSkins.filter(s => Array.isArray(s.alternates) && s.alternates.length > 0).length;
const multiSource = allSkins.filter(s => (Array.isArray(s.alternates) ? s.alternates.length : 0) + (s.url ? 1 : 0) > 1).length;

const out = {
  version: 3,
  generatedAt: new Date().toISOString(),
  source: 'Lumina/Yuyu base catalog + DrakeGFX roster/skin sources + MLBB wiki hero codenames',
  counts: {
    heroes: outHeroes.length,
    skins: allSkins.length,
    injectable,
    latest,
    multiSource,
    addedSkins: addedSkins.length,
    addedHeroes: addedHeroes.length,
  },
  heroes: outHeroes,
};

fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out));

console.log(JSON.stringify({
  out: OUT,
  generatedAt: out.generatedAt,
  counts: out.counts,
  addedHeroes,
  addedSkinsWithPacks: addedSkins.filter(s => s.injectable).length,
  addedSkinsWithoutPacks: addedSkins.filter(s => !s.injectable).length,
  filledUrls,
  replacedPrimaries,
  clearedUnavailable,
  latestTaggedCount: latestTagged.length,
  withAlternates,
  multiSource,
  deadUrlsLoaded: deadUrls.size,
  codenamesLoaded: Object.keys(codenameMap).length,
}, null, 2));
if (addedSkins.length) {
  console.log('\nAdded skins:');
  for (const s of addedSkins) console.log(`  ${s.injectable ? '+' : '-'} ${s.hero} — ${s.skin} [${s.tier}]${s.latest ? ' LATEST' : ''}${s.alternates ? ` (+${s.alternates} alt)` : ''}${s.url ? ` ${s.url}` : ''}`);
}
