#!/usr/bin/env node
/**
 * Builds the live SkinForge catalog by adding the newest MLBB heroes, skins and
 * community pack sources from DrakeGFX's public roster to our base catalog.
 *
 * Data sources:
 *   https://github.com/Pandee69420/DrakeGFX
 *     app/src/main/assets/roster/heroes.json
 *     app/src/main/assets/sources.json
 *     tools/skin_releases.json
 *
 * The merge is incremental and idempotent: existing heroes/skins keep their IDs
 * and working download URLs; missing content is appended with stable IDs.
 *
 * Usage:
 *   node build-latest-catalog.mjs --base catalog.json --out catalog.json
 *   node build-latest-catalog.mjs --base app/src/main/assets/catalog.json \
 *        --drake-root ../DrakeGFX --out catalog.json
 */
import fs from 'node:fs';
import path from 'node:path';

const DRAKE_RAW = 'https://raw.githubusercontent.com/Pandee69420/DrakeGFX/master';
const DRAKE_ASSETS = 'https://raw.githubusercontent.com/Pandee69420/DrakeGFX/master/app/src/main/assets';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const BASE = arg('base', 'catalog.json');
const OUT = arg('out', 'catalog.json');
const DRAKE_ROOT = arg('drake-root');

async function readJson(source) {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    let last;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(source, { headers: { 'User-Agent': 'SkinForge-catalog-builder/1.0' } });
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

function chooseSource(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const usable = list.filter(s => s && typeof s.url === 'string' && s.url.startsWith('https://'));
  // A GitHub release ZIP is stable; sfile links are resolved by the app.
  const github = usable.find(s => s.url.startsWith('https://github.com/'));
  if (github) return github;
  const sfile = usable.find(s => /^https:\/\/(sfile\.co|sfile\.mobi)\//.test(s.url));
  if (sfile) return sfile;
  return usable[0] || null;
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

const outHeroes = base.heroes.map(h => ({ ...h, skins: (h.skins || []).map(s => ({ ...s, flags: [...(s.flags || [])] })) }));
const heroByName = new Map(outHeroes.map(h => [norm(h.name), h]));
const usedHeroIds = new Set(outHeroes.map(h => h.id));
let nextHeroId = Math.max(0, ...usedHeroIds) + 1;

const releaseKeys = new Set(
  (releasesJson || []).map(r => `${norm(r.hero)}:${norm(r.name)}`)
);

const addedSkins = [];
const addedHeroes = [];
const filledUrls = [];
const latestTagged = [];
let newSourceCount = 0;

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
    };
    usedHeroIds.add(hero.id);
    outHeroes.push(hero);
    heroByName.set(heroKey, hero);
    addedHeroes.push({ id: hero.id, name: hero.name, slug: dh.slug });
  }

  const defaultDrakeSkin = (dh.skins || [])[0];
  for (const ds of dh.skins || []) {
    let skin = hero.skins.find(s => norm(s.name) === norm(ds.name));
    const releaseKey = `${norm(dh.slug)}:${norm(ds.name)}`;
    const isLatest = releaseKeys.has(releaseKey) || isNewHero;
    const pairing = sourcesJson[`${dh.slug}:${defaultDrakeSkin?.id}:${ds.id}`];
    const source = chooseSource(pairing);

    if (!skin) {
      const maxId = Math.max(0, ...hero.skins.map(s => Number(s.id) || 0));
      const id = maxId + 1;
      const flags = [];
      if (isLatest) flags.push('latest');
      if (String(ds.label || '').toLowerCase().includes('announced')) flags.push('announced');
      skin = {
        id,
        name: ds.name,
        tier: tierFor(ds.label, ds.id === defaultDrakeSkin?.id),
        image: drakeImage(ds.image),
        url: source ? source.url : '',
        urlKind: source ? 'default' : 'none',
        packRole: source ? 'target' : '',
        flags,
      };
      hero.skins.push(skin);
      addedSkins.push({
        hero: hero.name,
        skin: skin.name,
        tier: skin.tier,
        injectable: !!source,
        url: skin.url,
        latest: isLatest,
      });
      if (source) newSourceCount++;
    } else {
      if (!skin.url && source) {
        skin.url = source.url;
        skin.urlKind = 'default';
        skin.packRole = 'target';
        newSourceCount++;
        filledUrls.push({ hero: hero.name, skin: skin.name });
      }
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

const out = {
  version: 2,
  generatedAt: new Date().toISOString(),
  source: 'Lumina/Yuyu base catalog + DrakeGFX roster/skin sources (https://github.com/Pandee69420/DrakeGFX)',
  counts: {
    heroes: outHeroes.length,
    skins: allSkins.length,
    injectable,
    latest,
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
  latestTaggedCount: latestTagged.length,
}, null, 2));
if (addedSkins.length) {
  console.log('\nAdded skins:');
  for (const s of addedSkins) console.log(`  ${s.injectable ? '+' : '-'} ${s.hero} — ${s.skin} [${s.tier}]${s.latest ? ' LATEST' : ''}${s.url ? ` ${s.url}` : ''}`);
}
