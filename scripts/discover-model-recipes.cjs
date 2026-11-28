'use strict';
// Discover recipes jointly close under two existing forward models, on the stock dose grid.
// Coarse all-support proposal ranking uses a local quadratic approximation of CIEDE2000.
// Every polished result and all reported tolerances use the original full models.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const usage = [
  'Usage: node scripts/discover-model-recipes.cjs --output-dir DIRECTORY [--mode all|quick|deep|wide] [--ral 1000,1001] [--seed INTEGER]',
  'Requires Node 18+ and local repository sources only. Default mode: all.',
  'all runs the three discovery stages and merges distinct recipes for each RAL.',
  'A single deep or wide run reuses the preceding stages in the same directory.',
  'Override --seed across all stages for an alternative, reproducible proposal set.',
  'Nominal scores and sensitivity estimates are discovery diagnostics. Validate the frozen pool on independent draws.',
].join('\n');

const { values: args } = parseArgs({
  options: {
    'output-dir': { type: 'string' },
    mode: { type: 'string', default: 'all' },
    ral: { type: 'string' },
    seed: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (args.help) {
  console.log(usage);
  process.exit(0);
}
if (!args['output-dir']) throw new Error(usage);
const outputDir = path.resolve(args['output-dir']);
const stage = args.mode;
const fileNames = {
  quick: 'discovered.json',
  deep: 'discovered-deep.json',
  wide: 'discovered-wide.json',
};
if (!['all', ...Object.keys(fileNames)].includes(stage))
  throw new Error('Unknown discovery mode: ' + stage);
if (
  args.seed !== undefined &&
  (!/^\d+$/.test(args.seed) || Number(args.seed) > 0xffffffff)
)
  throw new Error('--seed requires an unsigned 32-bit integer.');
const src = (name) => require(path.join(__dirname, '..', 'src', name));
const cat = src('paint-catalog'),
  core = src('color-core'),
  orig = src('stocked-recipes');
const allTargets = cat.buildMixableTargets(src('qtc-ral-classic'));
const requested =
  args.ral === undefined
    ? null
    : new Set(args.ral.split(',').map((code) => code.trim()));
const targets = allTargets.filter((t) => !requested || requested.has(t.code));
if (requested && requested.size !== targets.length)
  throw new Error('--ral contains an unknown or excluded catalog code.');
const deps = {
  ColorCore: core,
  RecipeSearch: src('recipe-search'),
  FamilySpectra: src('family-spectra'),
};
const create = (c) =>
  src('production-runtime').create({ ...deps, paintCatalog: c });
const main = create(cat.PAINT_DATA);
const alt = create(
  Object.fromEntries(
    Object.entries(cat.PAINT_DATA).map(([k, v]) => [
      k,
      { ...v, referenceSpectrum: null },
    ]),
  ),
);
const paints = Object.keys(cat.PAINT_DATA)
  .filter((k) => cat.PAINT_DATA[k].purchaseStatus !== 'pending_purchase')
  .sort();
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const hashInputs = Object.fromEntries(
  [
    'color-core',
    'family-spectra',
    'production-runtime',
    'paint-catalog',
    'qtc-ral-classic',
    'recipe-search',
    'stocked-recipes',
  ].map((name) => [
    name,
    sha(
      fs
        .readFileSync(path.join(__dirname, '..', 'src', name + '.js'), 'utf8')
        .replace(/\r\n/g, '\n'),
    ),
  ]),
);
const runSpec = {
  algorithm: 'dual-model-grid-v1',
  seedOverride: args.seed === undefined ? null : Number(args.seed),
  codes: targets.map((t) => t.code),
  stock: paints,
  inputSha256: hashInputs,
  sourceTextNormalizedTo: 'LF',
};
fs.mkdirSync(outputDir, { recursive: true });
const readStage = (mode) => {
  const f = path.join(outputDir, fileNames[mode]);
  if (!fs.existsSync(f))
    throw new Error(
      'Missing ' + f + '. Use --mode all to regenerate the complete chain.',
    );
  const data = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual(
    data.settings.runSpec,
    runSpec,
    mode +
      ' inputs differ from this run. Use --mode all or a new output directory.',
  );
  return data;
};
function recipeKey(recipe) {
  return Object.keys(recipe)
    .sort()
    .map((k) => k + '=' + recipe[k])
    .join('|');
}
if (stage === 'all') {
  const childArgs = ['--output-dir', outputDir];
  if (args.ral !== undefined) childArgs.push('--ral', args.ral);
  if (args.seed !== undefined) childArgs.push('--seed', args.seed);
  const pooled = new Map(targets.map((t) => [t.code, new Map()]));
  const stages = {};
  for (const mode of Object.keys(fileNames)) {
    const child = spawnSync(
      process.execPath,
      [__filename, '--mode', mode, ...childArgs],
      { stdio: 'inherit' },
    );
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error(mode + ' search failed.');
    const data = readStage(mode);
    stages[mode] = data.settings;
    for (const row of data.rows) {
      const unique = pooled.get(row.code);
      for (const candidate of row.recipes) {
        const key = recipeKey(candidate.recipe);
        if (!unique.has(key)) unique.set(key, candidate);
      }
    }
  }
  const rows = Array.from(pooled, ([code, recipes]) => ({
    code,
    recipes: [...recipes.values()],
  }));
  const output = path.join(outputDir, 'discovered-combined.json');
  fs.writeFileSync(output, JSON.stringify({ settings: { stages }, rows }));
  console.log('Wrote', output);
  process.exit(0);
}
const wide = stage === 'wide',
  deep = stage !== 'quick';
const finalPath = path.join(outputDir, fileNames[stage]);
const initialSeed = runSpec.seedOverride ?? (wide ? 0x91762e : 0xfc1431);
const settings = {
  runSpec,
  stage,
  initialSeed,
  coats: 2,
  substrates: ['black', 'white'],
  objective:
    'Minimize the greater CIEDE2000 for the two models on black, with opacity/backing penalties.',
  variants: ['catalog family spectra', 'three-channel fallback'],
  gridGpl: 0.5,
  totalGpl: 106,
  minActiveGpl: 1,
  maxActive: 4,
  nominal: { maxDeltaE00: 3, minAlpha: 0.96, maxBackingShift: 3 },
  guarded: { maxDeltaE00: 2.5, minAlpha: 0.967, maxBackingShift: 2.65 },
  polishStepsInHalfGrams: [16, 8, 4, 2, 1],
  wideSensitivity: wide
    ? { doseErrorGpl: 0.2, relativeLoadError: 0.05, sigmaMultiplier: 1.8 }
    : null,
};
let randomState = initialSeed;
function u() {
  randomState = (Math.imul(1664525, randomState) + 1013904223) >>> 0;
  return (randomState + 0.5) / 4294967296;
}
function supportList(codes, max) {
  const out = [];
  function extend(list, start) {
    if (list.length) out.push(list);
    if (list.length < max)
      for (let i = start; i < codes.length; i++)
        extend([...list, codes[i]], i + 1);
  }
  extend([], 0);
  return out;
}
function toRecipe(s, v) {
  return Object.fromEntries(s.map((k, i) => [k, v[i] * 0.5]));
}
function toGrid(v) {
  const n = v.length,
    rem = 212 - 2 * n,
    sum = v.reduce((a, b) => a + b, 0);
  const raw = v.map((x) => (x * rem) / sum),
    z = raw.map((x) => Math.floor(x) + 2);
  const rank = z
    .map((_, i) => i)
    .sort(
      (a, b) => raw[b] - Math.floor(raw[b]) - (raw[a] - Math.floor(raw[a])),
    );
  const missing = 212 - z.reduce((a, b) => a + b, 0);
  for (let i = 0; i < missing; i++) z[rank[i]]++;
  return z;
}
function samples(n) {
  if (n === 1) return [[212]];
  const pool = new Map();
  const add = (v) => {
    const g = toGrid(v);
    pool.set(g.join(','), g);
  };
  if (n === 2) {
    for (let i = 2; i <= 210; i += deep ? 1 : 4) {
      const g = [i, 212 - i];
      pool.set(g.join(','), g);
    }
  } else {
    const den = n === 3 ? (deep ? 20 : 10) : deep ? 14 : 7;
    function split(v, left) {
      if (v.length === n - 1) {
        if (left >= 1) {
          const z = [...v, left];
          add(z);
          add(z.map((x) => x * x));
        }
        return;
      }
      for (let i = 1; i < left; i++) split([...v, i], left - i);
    }
    split([], den);
    const count = n === 4 ? (deep ? 420 : 55) : deep ? 160 : 45;
    for (let i = 0; i < count; i++) {
      const v = Array.from({ length: n }, () => -Math.log(u()));
      const p = i % 3 === 0 ? 2.5 : i % 3 === 1 ? 1 : 0.65;
      add(v.map((x) => x ** p));
    }
    for (let i = 0; i < n; i++) {
      add(Array.from({ length: n }, (_, j) => (i === j ? 600 : 1)));
      for (let j = 0; j < n; j++)
        if (j !== i)
          add(
            Array.from({ length: n }, (_, k) =>
              k === i ? 65 : k === j ? 8 : 1,
            ),
          );
    }
  }
  return [...pool.values()];
}
function localMetric(t) {
  const h = 0.01,
    z = t.targetLab,
    sq = (i, j) => {
      const a = z.slice();
      a[i] += h;
      if (j !== undefined) a[j] += h;
      return (core.deltaE2000(a, z) / h) ** 2;
    };
  const x = sq(0),
    y = sq(1),
    b = sq(2);
  return [x, y, b, sq(0, 1) - x - y, sq(0, 2) - x - b, sq(1, 2) - y - b];
}
const matrices = targets.map(localMetric);
function quad(a, t, m) {
  const x = a[0] - t[0],
    y = a[1] - t[1],
    z = a[2] - t[2];
  return (
    m[0] * x * x +
    m[1] * y * y +
    m[2] * z * z +
    m[3] * x * y +
    m[4] * x * z +
    m[5] * y * z
  );
}
// Target-independent optical colours and black-to-white backing shifts.
const black = [0, 0, 0],
  white = [255, 255, 255];
function optics(r) {
  const m = main.simulateOverSubstrate(r, black),
    a = alt.simulateOverSubstrate(r, black);
  const mw = main.simulateOverSubstrate(r, white),
    aw = alt.simulateOverSubstrate(r, white);
  return {
    m: m.lab,
    a: a.lab,
    alpha: m.alpha,
    shiftP: core.deltaE2000(m.lab, mw.lab),
    shiftA: core.deltaE2000(a.lab, aw.lab),
  };
}
const margin = (o, extra = 0) =>
  Math.max(0, 0.96 + extra * 0.007 - o.alpha) * 180 +
  Math.max(0, Math.max(o.shiftP, o.shiftA) - 3 + extra * 0.35) * 3;
const previous = new Map();
for (const previousStage of wide ? ['quick', 'deep'] : deep ? ['quick'] : []) {
  for (const row of readStage(previousStage).rows)
    previous.set(row.code, [...(previous.get(row.code) || []), ...row.recipes]);
}
const supports = supportList(paints, 4),
  leaders = targets.map(() => []);
const sets = Object.fromEntries([1, 2, 3, 4].map((n) => [n, samples(n)]));
let scored = 0;
const tic = Date.now();
for (const support of supports) {
  const records = targets.map(() => ({ cost: Infinity }));
  for (const grid of sets[support.length]) {
    const o = optics(toRecipe(support, grid));
    scored++;
    if (o.alpha < 0.89 || Math.max(o.shiftP, o.shiftA) > 10) continue;
    const penalty = margin(o, 0.5);
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i].targetLab,
        m = matrices[i];
      const cost =
        Math.sqrt(Math.max(quad(o.m, t, m), quad(o.a, t, m))) + penalty;
      if (cost < records[i].cost) records[i] = { support, grid, cost };
    }
  }
  records.forEach((r, i) => {
    if (r.grid) leaders[i].push(r);
  });
}
console.log(
  'Generated coarse starts',
  scored,
  'in',
  Math.round((Date.now() - tic) / 1000),
  's',
);
function optimize(t, proposals) {
  const cache = new Map();
  function evaluate(support, grid) {
    const recipe = toRecipe(support, grid),
      key = recipeKey(recipe);
    let v = cache.get(key);
    if (v) return v;
    const o = optics(recipe);
    const z = t.targetLab;
    const primary = core.deltaE2000(o.m, z),
      altScore = core.deltaE2000(o.a, z);
    v = {
      recipe,
      primary,
      alt: altScore,
      alpha: o.alpha,
      shiftPrimary: o.shiftP,
      shiftAlt: o.shiftA,
      penalty: margin(o, 0),
      guard: margin(o, 1),
      upper: Math.max(primary, altScore),
    };
    cache.set(key, v);
    return v;
  }
  const incumbents = main.lookupStockedCandidates(orig, t);
  const asSeed = (recipe) => {
    const support = Object.keys(recipe).sort();
    return { support, grid: support.map((k) => recipe[k] * 2) };
  };
  const before = previous.get(t.code) || [];
  const near =
    before.length > 0 &&
    Math.min(...before.map((v) => v.upper + v.penalty)) < 6.2;
  const starts = [
    ...proposals
      .sort((a, b) => a.cost - b.cost)
      .slice(0, wide && near ? 75 : deep ? 17 : 9),
    ...incumbents.map((c) => asSeed(c.recipe)),
  ];
  for (const last of previous.get(t.code) || [])
    starts.push(asSeed(last.recipe));
  const candidates = [];
  for (const item of starts) {
    const s = item.support;
    candidates.push(evaluate(s, item.grid));
    for (const weight of deep ? [0, 1] : [0.65]) {
      const objective = (v) =>
        v.upper +
        0.035 * (v.primary + v.alt) +
        (1 - weight) * v.penalty +
        weight * v.guard;
      let grid = item.grid.slice(),
        cur = evaluate(s, grid),
        current = objective(cur);
      for (const step of [16, 8, 4, 2, 1]) {
        for (let sweep = 0; sweep < 7; sweep++) {
          let nextGrid = grid,
            nextScore = current,
            next = cur;
          const tryMove = (delta) => {
            const g = grid.map((v, i) => v + delta[i] * step);
            if (g.some((v) => v < 2)) return;
            const c = evaluate(s, g),
              cost = objective(c);
            if (cost < nextScore - 1e-10) {
              next = c;
              nextScore = cost;
              nextGrid = g;
            }
          };
          for (let i = 0; i < s.length; i++)
            for (let j = 0; j < s.length; j++)
              if (i !== j) {
                const delta = Array(s.length).fill(0);
                delta[i] = -1;
                delta[j] = 1;
                tryMove(delta);
              }
          if (deep && step <= 4 && s.length >= 3) {
            for (let i = 0; i < s.length; i++)
              for (let j = 0; j < s.length; j++)
                for (let k = j + 1; k < s.length; k++)
                  if (i !== j && i !== k) {
                    const v = Array(s.length).fill(0);
                    v[i] = 2;
                    v[j] = v[k] = -1;
                    tryMove(v);
                    tryMove(v.map((x) => -x));
                  }
          }
          if (nextGrid === grid) break;
          grid = nextGrid;
          current = nextScore;
          cur = next;
        }
      }
      candidates.push(cur);
    }
  }
  // Account for independent weighing and optical loading uncertainty using a local
  // delta-method approximation. Independent full Monte Carlo verification lives outside this script.
  if (wide && near) {
    const sensitivity = new Map();
    function robust(v) {
      if (sensitivity.has(v)) return sensitivity.get(v);
      const variance = [0, 0, 0, 0, 0],
        baseline = [v.primary, v.alt, v.alpha, v.shiftPrimary, v.shiftAlt];
      for (const [p, dose] of Object.entries(v.recipe)) {
        const delta = 0.05;
        const o = optics({ ...v.recipe, [p]: dose + delta });
        const endpoint = [
          core.deltaE2000(o.m, t.targetLab),
          core.deltaE2000(o.a, t.targetLab),
          o.alpha,
          o.shiftP,
          o.shiftA,
        ];
        const varMass =
          (dose * dose * 0.05 * 0.05 + 0.2 * 0.2 * (1 + (0.05 * 0.05) / 3)) / 3;
        for (let j = 0; j < variance.length; j++)
          variance[j] += ((endpoint[j] - baseline[j]) / delta) ** 2 * varMass;
      }
      const [p, a, h, sp, sa] = variance.map((v) => 1.8 * Math.sqrt(v));
      const value =
        Math.max(v.primary + p, v.alt + a) +
        0.025 * (v.primary + p + v.alt + a) +
        Math.max(0, 0.96 - v.alpha + h) * 180 +
        Math.max(0, Math.max(v.shiftPrimary + sp, v.shiftAlt + sa) - 3) * 3;
      sensitivity.set(v, value);
      return value;
    }
    const shortlist = [...new Set(candidates)]
      .sort((a, b) => a.upper + a.guard - b.upper - b.guard)
      .slice(0, 32)
      .sort((a, b) => robust(a) - robust(b));
    const seen = new Set();
    for (const c of shortlist) {
      const id = Object.keys(c.recipe).sort().join(',');
      if (seen.has(id)) continue;
      seen.add(id);
      let { support, grid } = asSeed(c.recipe),
        best = c,
        value = robust(c);
      for (const st of [4, 2, 1]) {
        for (let sweep = 0; sweep < 5; sweep++) {
          let ng = grid,
            nb = best,
            nv = value;
          for (let i = 0; i < grid.length; i++)
            for (let j = 0; j < grid.length; j++)
              if (i !== j && grid[i] >= 2 + st) {
                const g = grid.slice();
                g[i] -= st;
                g[j] += st;
                const v = evaluate(support, g),
                  risk = robust(v);
                if (risk < nv - 1e-10) {
                  nv = risk;
                  ng = g;
                  nb = v;
                }
              }
          if (ng === grid) break;
          grid = ng;
          value = nv;
          best = nb;
        }
      }
      candidates.push(best);
      if (seen.size >= 8) break;
    }
    const byRisk = [...new Set(candidates)]
      .filter((v) => v.upper + v.penalty < 6.5)
      .sort((a, b) => robust(a) - robust(b));
    for (const v of byRisk.slice(0, 6)) v.discoveryApprox = robust(v);
  }
  // Preserve distinct recipe choices, including near colour / larger opacity headroom tradeoffs.
  const dedup = new Set(),
    chosen = [];
  const add = (v) => {
    if (!dedup.has(v)) {
      dedup.add(v);
      chosen.push(v);
    }
  };
  if (wide)
    for (const v of candidates) if (v.discoveryApprox !== undefined) add(v);
  for (const guardWeight of [1, 0, 0.5]) {
    const sorted = [...candidates].sort(
      (a, b) =>
        a.upper +
        guardWeight * a.guard +
        (1 - guardWeight) * a.penalty -
        (b.upper + guardWeight * b.guard + (1 - guardWeight) * b.penalty),
    );
    const unique = [...new Set(sorted)];
    for (const candidate of (wide ? unique : sorted).slice(
      0,
      wide ? 5 : deep ? 9 : 6,
    ))
      add(candidate);
  }
  for (const c of incumbents) {
    const seed = asSeed(c.recipe),
      candidate = evaluate(seed.support, seed.grid);
    if (!dedup.has(candidate)) {
      dedup.add(candidate);
      chosen.push(candidate);
    }
  }
  for (const v of chosen) {
    const x = main.evaluateRecipe(v.recipe, t),
      y = alt.evaluateRecipe(v.recipe, t);
    assert.ok(
      Math.abs(x.dE - v.primary) < 1e-8 && Math.abs(y.dE - v.alt) < 1e-8,
    );
    assert.equal(
      Object.values(v.recipe).reduce((a, b) => a + b, 0),
      106,
    );
    assert.ok(v.alpha >= 0 && v.alpha <= 1);
    const entries = Object.entries(v.recipe);
    assert.ok(
      entries.length >= 1 &&
        entries.length <= 4 &&
        entries.every(
          ([k, g]) => paints.includes(k) && g >= 1 && Number.isInteger(g * 2),
        ),
    );
  }
  return { code: t.code, recipes: chosen };
}
const rows = targets.map((t, i) => optimize(t, leaders[i]));
const summary = {
  nominal: rows.filter((r) =>
    r.recipes.some((x) => x.upper <= 3 && x.penalty === 0),
  ).length,
  guarded: rows.filter((r) =>
    r.recipes.some((x) => x.upper <= 2.5 && x.guard === 0),
  ).length,
  seconds: (Date.now() - tic) / 1000,
  coarseScored: scored,
};
fs.writeFileSync(finalPath, JSON.stringify({ settings, summary, rows }));
console.log(stage, summary);
