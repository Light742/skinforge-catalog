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
const EXTRA_SOURCES_PATH = arg('extra-sources', firstExisting([
  path.join(SCRIPT_DIR, 'extra-sources.json'),
  path.join(SCRIPT_DIR, '..', 'extra-sources.json'),
  path.join(SCRIPT_DIR, '..', 'catalog-tools', 'extra-sources.json'),
  path.join(process.cwd(), 'extra-sources.json'),
]));

async function readJson(source) {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    const urls = [source];
    if (source.startsWith('https://raw.githubusercontent.com/Pandee69420/DrakeGFX/master/')) {
      urls.push(source.replace(
        'https://raw.githubusercontent.com/Pandee69420/DrakeGFX/master/',
        'https://github.com/Pandee69420/DrakeGFX/raw/master/',
      ));
    }
    let last;
    // GitHub's raw CDN occasionally returns a transient 5xx; retry each URL
    // with increasing backoff before giving up on a scheduled refresh.
    for (let attempt = 1; attempt <= 6; attempt++) {
      for (const url of urls) {
        try {
          const res = await fetch(url, {
            headers: { 'User-Agent': 'SkinForge-catalog-builder/2.0' },
            signal: AbortSignal.timeout(30000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
          return JSON.parse(await res.text());
        } catch (e) {
          last = e;
        }
      }
      if (attempt < 6) await new Promise(r => setTimeout(r, 2000 * attempt));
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

// Hosts the app knows how to download from: GitHub raw/releases directly, plus
// sfile.co, modsfire.com, and mediafire.com via in-app resolvers.
const PACK_HOSTS = new Set([
  'github.com', 'raw.githubusercontent.com',
  'sfile.co', 'www.sfile.co', 'sfile.mobi', 'www.sfile.mobi',
  'modsfire.com', 'www.modsfire.com',
  'mediafire.com', 'www.mediafire.com', 'm.mediafire.com',
]);

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function isSupportedPackUrl(url) {
  return typeof url === 'string' && url.startsWith('https://') && PACK_HOSTS.has(hostOf(url));
}

function sourceRank(url) {
  const h = hostOf(url);
  if (h === 'github.com' || h === 'raw.githubusercontent.com') return 0;
  if (h.includes('sfile.')) return 1;
  return 2;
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

// Prefer sources whose uploader label says they are the newest/default-base
// build. This fixes old base-catalog mix-ups (e.g. Balmond's Razor Edge and
// Vulcan Lionheart were swapped) and promotes "NEW UPDATE"/"REVAMPED" packs
// over stale primaries when a curated default-base source exists.
function freshnessScore(name) {
  const n = String(name || '').toLowerCase();
  let score = 0;
  if (n.includes('new update')) score += 6;
  if (n.includes('update')) score += 4;
  if (n.includes('revamp')) score += 4;
  if (n.includes('latest')) score += 3;
  if (/\bv[23]\b/.test(n)) score += 2;
  if (n.includes('default')) score += 1;
  return score;
}

function preferredDefaultSource(allSources, currentUrl) {
  if (!Array.isArray(allSources) || allSources.length === 0) return null;
  const scored = allSources.map((s, index) => ({ ...s, index, score: freshnessScore(s.name) }));
  const maxScore = Math.max(...scored.map(s => s.score));
  const top = scored.filter(s => s.score === maxScore);
  const current = scored.find(s => s.url === currentUrl);
  if (current && current.score === maxScore) return current.url;
  // Among equally fresh sources, DrakeGFX generally lists the newest last.
  return top[top.length - 1].url;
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
const extraSourcesList = EXTRA_SOURCES_PATH ? (await readJson(EXTRA_SOURCES_PATH) || []) : [];
const codenameMap = CODENAMES_PATH ? (await readJson(CODENAMES_PATH) || {}) : {};
const codenamesOf = (value) => Array.isArray(value)
  ? value.map(v => String(v || '').trim()).filter(Boolean)
  : (String(value || '').trim() ? [String(value).trim()] : []);
const codenameByNorm = new Map(
  Object.entries(codenameMap).map(([name, codes]) => [norm(name), codenamesOf(codes)]),
);
const codenamesFor = (name) => codenamesOf(codenameMap[name] ?? codenameByNorm.get(norm(name)));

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

const outHeroes = base.heroes.map(h => {
  const codes = codenamesFor(h.name);
  const aliases = [...new Set([
    ...codes,
    ...(Array.isArray(h.codenameAliases) ? h.codenameAliases : []),
    ...(codes.length ? [] : [h.codename]),
  ].map(v => String(v || '').trim()).filter(Boolean))];
  return {
    ...h,
    codename: codes[0] || h.codename || '',
    codenameAliases: aliases,
    skins: (h.skins || []).map(s => ({
      ...s,
      flags: [...(s.flags || [])],
      alternates: Array.isArray(s.alternates) ? [...s.alternates] : [],
    })),
  };
});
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
let reprioritizedCount = 0;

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
      codename: codenamesFor(dh.name)[0] || '',
      codenameAliases: codenamesFor(dh.name),
    };
    usedHeroIds.add(hero.id);
    outHeroes.push(hero);
    heroByName.set(heroKey, hero);
    addedHeroes.push({ id: hero.id, name: hero.name, slug: dh.slug });
  } else {
    const codes = codenamesFor(hero.name);
    if (codes.length) {
      hero.codename = codes[0];
      hero.codenameAliases = [...new Set([...codes, ...(hero.codenameAliases || [])])];
    }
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
      const existingAlts = (Array.isArray(skin.alternates) ? skin.alternates : [])
        .map(u => String(u || '').trim())
        .filter(u => isSupportedPackUrl(u) && !deadUrls.has(u));
      const knownUrls = [...new Set([currentUrl, ...existingAlts, ...allSources.map(s => s.url)]
        .filter(u => isSupportedPackUrl(u) && !deadUrls.has(u)))];
      const primaryUsable = isSupportedPackUrl(currentUrl) && !deadUrls.has(currentUrl);
      let alternateUrls = [];

      // Only manage direct/default entries here; skin-to-skin compatibility entries
      // keep their own URL semantics.
      if (skin.urlKind === 'default' || !currentUrl || (skin.urlKind === 'skinToSkin' && allSources.length > 0)) {
        const isBackupWithLiveUrl = currentUrl && skin.packRole === 'backup';
        const preferred = isBackupWithLiveUrl ? null : preferredDefaultSource(allSources, currentUrl);
        if (preferred) {
          // Curated default-base source wins over an inherited base-catalog link.
          // Keep the old primary and every other source as fallbacks.
          if (preferred !== currentUrl) {
            if (currentUrl) {
              reprioritizedCount++;
            } else {
              filledUrls.push({ hero: hero.name, skin: skin.name });
              newSourceCount++;
            }
          }
          skin.url = preferred;
          skin.urlKind = 'default';
          skin.packRole = 'target';
          delete skin.compat;
          const ordered = [...new Set([
            preferred,
            ...(currentUrl ? [currentUrl] : []),
            ...allSources.map(s => s.url),
            ...existingAlts,
          ].filter(u => isSupportedPackUrl(u) && !deadUrls.has(u)))];
          alternateUrls = ordered.filter(u => u !== preferred);
        } else if (knownUrls.length > 0) {
          // Keep a live primary. If it is dead (or was an image/unsupported host),
          // promote the best known fallback instead of advertising a broken link.
          const primary = primaryUsable ? currentUrl : knownUrls[0];
          if (!primaryUsable) {
            if (currentUrl) {
              replacedPrimaries.push({ hero: hero.name, skin: skin.name, from: currentUrl, to: primary });
            } else {
              filledUrls.push({ hero: hero.name, skin: skin.name });
            }
            newSourceCount++;
          }
          if (!primaryUsable || skin.urlKind !== 'default') {
            skin.url = primary;
            skin.urlKind = 'default';
            skin.packRole = 'target';
          }
          alternateUrls = knownUrls.filter(u => u !== primary);
        } else if (currentUrl || existingAlts.length > 0) {
          // No live source left: stop advertising it as ready until the catalog
          // update picks up a new source.
          if (currentUrl) clearedUnavailable.push({ hero: hero.name, skin: skin.name, url: currentUrl });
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

// Verified against the actual bundle strings:
//   Balmond_razor_edge.zip  -> fuwang_skin08 (Razor Edge)
//   balmond-collector-titans.zip -> fuwang_skin10 (Vulcan Lionheart)
// The old Lumina base had these two primary URLs swapped. Pin the verified
// GitHub packs as primaries and keep only matching sources as fallbacks.
{
  const balmond = outHeroes.find(h => norm(h.name) === 'balmond');
  const razor = balmond?.skins.find(s => norm(s.name) === 'razoredge');
  const vulcan = balmond?.skins.find(s => norm(s.name) === 'vulcanlionheart');
  if (razor) {
    razor.url = 'https://github.com/RyuDevGFX/version2/raw/main/Version_2.8/Upcoming%20Skin/Balmond_razor_edge.zip';
    razor.urlKind = 'default';
    razor.packRole = 'target';
    razor.alternates = ['https://sfile.co/7E5KCYGc3C3'];
  }
  if (vulcan) {
    // OHcLEKV1elY (98 files) has all 4 CAB-matched hero_fuwang_skin* bundles PLUS
    // all 23 zzp2_f bone/weapon/head/hair/cape bundles, kuangzhanshi_changzhu,
    // dazhao_qishou01/02, and sfx_100211.2021.bnk (6nVJ5bj26od was missing 28 files).
    vulcan.url = 'https://sfile.co/OHcLEKV1elY';
    vulcan.urlKind = 'default';
    vulcan.packRole = 'target';
    vulcan.alternates = [
      'https://sfile.co/6nVJ5bj26od',
      'https://www.mediafire.com/file/9xiq54fehnfwuw6/Balmond_Titans_-_Default.zip/file',
      'https://sfile.co/U3If7bz0Hn7',
      'https://github.com/RyuDevGFX/updated-skin-v2/raw/main/balmond-collector-titans.zip',
    ];
  }
}

// Merge verified missing-skin packs discovered across community GitHub repos
// and DrakeGFX (extra-sources.json). Only fills skins that do not yet have a
// working default-base pack (or appends verified alternates).
let extraFilledCount = 0;
for (const entry of Array.isArray(extraSourcesList) ? extraSourcesList : []) {
  const hero = outHeroes.find(h => norm(h.name) === norm(entry.hero));
  const skin = hero?.skins.find(s => norm(s.name) === norm(entry.skin));
  const url = String(entry.url || '').trim();
  if (!skin || !isSupportedPackUrl(url) || deadUrls.has(url)) continue;
  if (!isInjectable(skin)) {
    skin.url = url;
    skin.urlKind = 'default';
    skin.packRole = entry.isDefault ? 'backup' : 'target';
    delete skin.compat;
    skin.flags = (skin.flags || []).filter(f => f !== 'source-offline');
    extraFilledCount++;
  } else if (skin.url !== url && !(skin.alternates || []).includes(url)) {
    skin.alternates = [...(skin.alternates || []), url];
  }
}

// "Celestial Guardian" is the older/alternate name for the same Tigreal
// Collector skin as "Celestial General" (both packs use in-game skin09 and
// share identical assets). Keep the old entry for existing records, but point
// it at the same newest default-base sources as Celestial General.
{
  const tigreal = outHeroes.find(h => norm(h.name) === 'tigreal');
  const general = tigreal?.skins.find(s => norm(s.name) === 'celestialgeneral');
  const guardian = tigreal?.skins.find(s => norm(s.name) === 'celestialguardian');
  if (general && guardian && general.url) {
    guardian.url = general.url;
    guardian.urlKind = general.urlKind;
    guardian.packRole = general.packRole;
    guardian.alternates = [...(general.alternates || [])];
    guardian.flags = [...new Set([...(guardian.flags || []), ...(general.flags || [])])];
  }
}

// The early RyuDevGFX Freya M8 / Prime mirrors (built 2026-11-26 before MLBB's
// 22.1.88 M8 release patch) shipped an outdated AnimatorController (152 KB vs
// MLBB 22.1.88's 171 KB) and old ObjectOption2 schema (264 B vs 252 B) without
// DynamicBonesV5 or taunt02/03, causing Freya Ardent Blaze to fail in matches.
// In addition, Freya's Basic skin ("Dark Rose", hero_freya_skin01_add) shares
// Default's next_freya_* skill effects, so players owning Dark Rose got Ardent
// Blaze skill effects on the original Valkyrie/Dark Rose 3D model when only
// hero_freya_skin was replaced. Pin our verified unified Default+Basic MLBB
// 22.1.88 Ardent Blaze pack (hosted on GitHub Releases CDN, sfile fallback) and
// Vemozky / Ryuu's updated post-patch Blaze of Dawn packs.
{
  const freya = outHeroes.find(h => norm(h.name) === 'freya');
  const ardent = freya?.skins.find(s => norm(s.name) === 'ardentblaze');
  const prime = freya?.skins.find(s => norm(s.name) === 'blazeofdawn');
  if (ardent) {
    ardent.url = 'https://github.com/Light742/skinforge-catalog/releases/download/packs-v1/Freya-M8-Ardent-Blaze-Default-Basic-MLBB22.zip';
    ardent.urlKind = 'default';
    ardent.packRole = 'target';
    ardent.alternates = [
      'https://sfile.co/8DoPx2eupkj',
    ];
    ardent.flags = (ardent.flags || []).filter(f => f !== 'source-offline');
  }
  if (prime) {
    prime.url = 'https://sfile.co/nh5E8tfwZU0';
    prime.urlKind = 'default';
    prime.packRole = 'target';
    prime.alternates = [
      'https://sfile.co/gbaEZl7lVvb',
      'https://sfile.co/ZTtSugp558V',
    ];
    prime.flags = (prime.flags || []).filter(f => f !== 'source-offline');
  }
}

outHeroes.sort((a, b) => a.name.localeCompare(b.name, 'en'));

const allSkins = outHeroes.flatMap(h => h.skins.map(s => ({ ...s, heroName: h.name, heroId: h.id, heroTier: h.role })));
const injectable = allSkins.filter(isInjectable).length;
const latest = allSkins.filter(s => (s.flags || []).includes('latest')).length;
const withAlternates = allSkins.filter(s => Array.isArray(s.alternates) && s.alternates.length > 0).length;
const multiSource = allSkins.filter(s => (Array.isArray(s.alternates) ? s.alternates.length : 0) + (s.url ? 1 : 0) > 1).length;

const out = {
  version: 4,
  generatedAt: new Date().toISOString(),
  source: 'Lumina/Yuyu base catalog + DrakeGFX roster/skin sources + MLBB wiki hero codenames/aliases',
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
  reprioritizedCount,
  withAlternates,
  multiSource,
  deadUrlsLoaded: deadUrls.size,
  codenamesLoaded: Object.values(codenameMap).filter(v => codenamesOf(v).length > 0).length,
}, null, 2));
if (addedSkins.length) {
  console.log('\nAdded skins:');
  for (const s of addedSkins) console.log(`  ${s.injectable ? '+' : '-'} ${s.hero} — ${s.skin} [${s.tier}]${s.latest ? ' LATEST' : ''}${s.alternates ? ` (+${s.alternates} alt)` : ''}${s.url ? ` ${s.url}` : ''}`);
}
