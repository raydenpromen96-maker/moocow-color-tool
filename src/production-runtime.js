(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MooCowProductionRuntime = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SPECTRAL_WAVELENGTHS = Object.freeze([400, 430, 460, 490, 520, 550, 580, 610, 640, 670, 700]);
  const D65_30NM = Object.freeze([82.7549, 86.6823, 117.812, 108.811, 104.79, 104.046, 95.788, 89.5991, 83.6992, 82.2778, 71.6091]);
  const CIE_1931_2DEG_30NM = Object.freeze({
    x: Object.freeze([0.01431, 0.2839, 0.2908, 0.03201, 0.06327, 0.4334499, 0.9163, 1.0026, 0.4479, 0.0874, 0.01135916]),
    y: Object.freeze([0.000396, 0.0116, 0.06, 0.20802, 0.71, 0.9949501, 0.87, 0.503, 0.175, 0.032, 0.004102]),
    z: Object.freeze([0.06785001, 1.3856, 1.6692, 0.46518, 0.07824999, 0.00875, 0.00165, 0.00034, 0.00002, 0, 0])
  });
  // 光谱配色模型（v5）：11 波长点（400-700nm 每 30nm）单常数 Kubelka-Munk。
  // 反射率来自 src/family-spectra.js 的实测/锚定档案（GOLDEN 实测 9 支、
  // CHSOS Pigments Checker 丙烯粘合剂实测 4 支、PG7 平移+官方本色锚定 1 支），
  // 不再使用任何手工编造的近似曲线。混合权重 = 色浆克数 × 官方颜料含量%
  // （有效颜料质量；水/乙二醇/助剂成膜后不占体积）。代理数据，待 45 卡实测校准替换。
  const REFERENCE_TRUST = Object.freeze({ high: 0.82, medium: 0.62, low: 0.42 });
  const TOTAL_PIGMENT_PER_LITER = 106;
  const CANDIDATE_SEARCH_POLICY = Object.freeze({ totalGpl: 106, gridGpl: 0.5, minActiveGpl: 1.0, maxActive: 4, candidateCount: 3 });
  const CANDIDATE_SEARCH_BOUNDS = Object.freeze({ maxSupports: 30, maxRefinementSteps: 60 });
  // Bump when seed search, refinement or recommendation ranking changes.
  const STOCK_SEARCH_REVISION = '2026-11-28-consensus-1';
  const BLACK_SUBSTRATE_RGB = Object.freeze([0, 0, 0]);
  const WHITE_SUBSTRATE_RGB = Object.freeze([255, 255, 255]);
  const BLACK_XYZ = Object.freeze([0, 0, 0]);
  const D65_WHITE_XYZ = Object.freeze([95.047, 100, 108.883]);
  const TWO_COAT_PASS_DE = 3.0;
  const TWO_COAT_WARNING_DE = 6.0;
  const GRADE_ORDER = Object.freeze({ excellent: 0, pass: 1, warning: 2, fail: 3 });

  function cloneCatalog(rawCatalog) {
    return Object.fromEntries(Object.entries(rawCatalog || {}).map(([code, pigment]) => [code, {
      ...pigment,
      aliases: pigment.aliases ? [...pigment.aliases] : undefined,
      manualLab: pigment.manualLab ? [...pigment.manualLab] : undefined
    }]));
  }

  function deepFreeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    Object.values(value).forEach(deepFreeze);
    return Object.freeze(value);
  }

  const LEGACY_SCREENING_PROVENANCE = deepFreeze({
    evidence_class: 'proxy_measured_spectra_km_model',
    calibration_status: 'uncalibrated_proxy_spectra_pending_drawdown_measurement',
    physical_accuracy_verified: false,
    measured_current_batch: false,
    runtime_activation_permitted: false
  });

  function create(dependencies) {
    const { ColorCore, RecipeSearch, FamilySpectra, paintCatalog } = dependencies || {};
    if (!ColorCore || !RecipeSearch || !paintCatalog) {
      throw new TypeError('production runtime requires ColorCore, RecipeSearch, and paintCatalog');
    }

    const {
      hexToRgb,
      rgbToHex,
      srgbToLinear,
      linearToSrgb,
      clampR,
      getKS,
      getRfromKS,
      rgbToLab,
      deltaE2000,
      deriveModelColor
    } = ColorCore;
    const catalog = cloneCatalog(paintCatalog);

    function normalizeCurve(curve) {
      if (!Array.isArray(curve) || curve.length !== SPECTRAL_WAVELENGTHS.length) return null;
      if (curve.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)) return null;
      return curve.map(clampR);
    }

    function linearToRgbFloat(value) {
      return Math.max(0, Math.min(255, linearToSrgb(Math.max(0, value)) * 255));
    }

    function xyzToRgb(X, Y, Z) {
      X /= 100; Y /= 100; Z /= 100;
      const r = X * 3.2406 + Y * -1.5372 + Z * -0.4986;
      const g = X * -0.9689 + Y * 1.8758 + Z * 0.0415;
      const b = X * 0.0557 + Y * -0.2040 + Z * 1.0570;
      return [linearToRgbFloat(r), linearToRgbFloat(g), linearToRgbFloat(b)];
    }

    function labToRgbFloat(L, a, b) {
      let y = (L + 16) / 116;
      let x = a / 500 + y;
      let z = y - b / 200;
      const pivot = value => {
        const cubed = value * value * value;
        return cubed > 0.008856 ? cubed : (value - 16 / 116) / 7.787;
      };
      x = 95.047 * pivot(x);
      y = 100 * pivot(y);
      z = 108.883 * pivot(z);
      return xyzToRgb(x, y, z);
    }

    function spectrumToXyz(reflectance) {
      let X = 0, Y = 0, Z = 0, whiteX = 0, whiteY = 0, whiteZ = 0;
      reflectance.forEach((value, index) => {
        const illuminant = D65_30NM[index];
        const cx = CIE_1931_2DEG_30NM.x[index];
        const cy = CIE_1931_2DEG_30NM.y[index];
        const cz = CIE_1931_2DEG_30NM.z[index];
        X += value * illuminant * cx; Y += value * illuminant * cy; Z += value * illuminant * cz;
        whiteX += illuminant * cx; whiteY += illuminant * cy; whiteZ += illuminant * cz;
      });
      return [(X / whiteX) * D65_WHITE_XYZ[0], (Y / whiteY) * D65_WHITE_XYZ[1], (Z / whiteZ) * D65_WHITE_XYZ[2]];
    }

    function getReferenceTrust(pigment) {
      return REFERENCE_TRUST[pigment.referenceConfidence] || 0.5;
    }

    function getPigmentLoadFactor(pigment) {
      const pigmentFactor = Math.sqrt(Math.max(0.20, (pigment.pigmentContent || 42) / 42));
      const solidFactor = Math.sqrt(Math.max(0.35, (pigment.solidContent || 55) / 55));
      const densityFactor = Math.sqrt(Math.max(0.45, (pigment.density || 1.25) / 1.25));
      return pigmentFactor * solidFactor * densityFactor;
    }

    function preparePigments() {
      if (Object.isFrozen(catalog)) return catalog;
      Object.values(catalog).forEach(pigment => {
        const modelColor = deriveModelColor(pigment);
        pigment.lab = modelColor.modelLab;
        pigment.displayRgb = modelColor.displayRgb;
        pigment.physicsRgb = labToRgbFloat(...modelColor.modelLab);
        pigment.hex = pigment.hex || rgbToHex(pigment.physicsRgb);
        pigment.modelInput = modelColor.modelLabSource;
        pigment.displayConflictDE = modelColor.displayConflictDE;
        pigment.effectiveStrength = (pigment.mixStrength || pigment.strength || 1.0) * (pigment.colorStrength || 1.0);
        const sourceSpectrum = Object.prototype.hasOwnProperty.call(pigment, 'referenceSpectrum')
          ? pigment.referenceSpectrum
          : (FamilySpectra?.PROFILES[pigment.ci]?.reflectance ?? null);
        pigment.referenceSpectrum = normalizeCurve(sourceSpectrum);
        pigment.referenceKs = pigment.referenceSpectrum?.map(getKS) || null;
        pigment.familySpectralProfile = FamilySpectra?.PROFILES[pigment.ci] || null;
        pigment.spectralRgb = pigment.referenceSpectrum ? xyzToRgb(...spectrumToXyz(pigment.referenceSpectrum)) : pigment.physicsRgb;
        pigment.referenceWeight = getReferenceTrust(pigment);
        const angle = Math.atan2(pigment.lab[2], pigment.lab[1]) * 180 / Math.PI;
        pigment.hue = angle < 0 ? angle + 360 : angle;
        pigment.chroma = Math.sqrt(pigment.lab[1] ** 2 + pigment.lab[2] ** 2);
        const rgb = pigment.physicsRgb;
        pigment.linear = [srgbToLinear(rgb[0] / 255), srgbToLinear(rgb[1] / 255), srgbToLinear(rgb[2] / 255)];
        pigment.ks = pigment.linear.map(getKS);
      });
      return catalog;
    }

    function resolvePaintCode(code) {
      if (catalog[code]) return code;
      return Object.keys(catalog).find(key => (catalog[key].aliases || []).includes(code)) || code;
    }

    function resolveWetDensity(paintCode) {
      const code = resolvePaintCode(String(paintCode));
      const pigment = catalog[code];
      if (!pigment) throw new RangeError(`Unknown paint code: ${paintCode}`);
      const density = Number(pigment.density);
      if (!Number.isFinite(density) || density <= 0) {
        throw new RangeError(`Missing positive wet density for paint code: ${code}`);
      }
      return { code, density };
    }

    function wetMassToVolumeMl(paintCode, wetMassG) {
      const mass = Number(wetMassG);
      if (!Number.isFinite(mass) || mass < 0) {
        throw new RangeError('wet mass must be a finite non-negative number');
      }
      return mass / resolveWetDensity(paintCode).density;
    }

    function wetMassToVolumeMlOrNull(paintCode, wetMassG) {
      try {
        return wetMassToVolumeMl(paintCode, wetMassG);
      } catch {
        return null;
      }
    }

    function wetVolumeToMassG(paintCode, wetVolumeMl) {
      const volume = Number(wetVolumeMl);
      if (!Number.isFinite(volume) || volume < 0) {
        throw new RangeError('wet volume must be a finite non-negative number');
      }
      return volume * resolveWetDensity(paintCode).density;
    }

    function recipeWetMassToVolumeMl(recipe) {
      if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) {
        throw new TypeError('wet-mass recipe must be an object');
      }
      return Object.entries(recipe).reduce((total, [code, mass]) => total + wetMassToVolumeMl(code, mass), 0);
    }

    function recipeWetMassToVolumeMlOrNull(recipe) {
      try {
        return recipeWetMassToVolumeMl(recipe);
      } catch {
        return null;
      }
    }

    // 配方每支色浆的 g/L → mL/L（用供应商标称湿密度换算；缺密度时该支为 null）
    function recipeGplToMlPerL(recipeGpl) {
      return Object.fromEntries(Object.entries(recipeGpl || {}).map(([code, gpl]) => [
        code,
        wetMassToVolumeMlOrNull(code, gpl)
      ]));
    }

    function getRecipeEntries(recipe, options = {}) {
      const sum = Object.values(recipe || {}).reduce((total, value) => total + Math.max(0, Number(value) || 0), 0);
      if (sum <= 0) return [];
      const factor = options.volumeFactor || 1;
      return Object.entries(recipe).map(([rawCode, rawWeight]) => {
        const code = resolvePaintCode(rawCode);
        const weight = Math.max(0, Number(rawWeight) || 0);
        const pigment = catalog[code];
        if (!pigment || weight <= 0) return null;
        const fraction = weight / sum;
        const gramsPerLiter = options.totalGramsPerLiter ? fraction * options.totalGramsPerLiter : weight / factor;
        return { code, pigment, weight, fraction, gramsPerLiter };
      }).filter(Boolean);
    }

    function simulateMixKsRgb(entries) {
      let totalWeight = 0;
      let numR = 0, numG = 0, numB = 0;
      entries.forEach(({ weight, pigment }) => {
        const effectiveWeight = weight * (pigment.effectiveStrength || 1.0) * getPigmentLoadFactor(pigment);
        totalWeight += effectiveWeight;
        numR += effectiveWeight * pigment.ks[0];
        numG += effectiveWeight * pigment.ks[1];
        numB += effectiveWeight * pigment.ks[2];
      });
      if (totalWeight === 0) return [255, 255, 255];
      return [
        linearToRgbFloat(getRfromKS(numR / totalWeight)),
        linearToRgbFloat(getRfromKS(numG / totalWeight)),
        linearToRgbFloat(getRfromKS(numB / totalWeight))
      ];
    }

    function mixSpectralXyz(entries) {
      if (!entries.length || entries.some(({ pigment }) => !pigment.referenceKs)) return null;
      const ks = SPECTRAL_WAVELENGTHS.map(() => 0);
      let totalWeight = 0;
      entries.forEach(({ weight, pigment }) => {
        // 有效颜料质量 = 色浆克数 × 官方颜料含量%（pigmentContent），与
        // experiments/whatif-real-spectra.mjs 验证过的模型一致；未公开含量按 40% 兜底。
        const effectiveWeight = weight * (Number(pigment.pigmentContent) || 40) / 100;
        totalWeight += effectiveWeight;
        pigment.referenceKs.forEach((value, index) => { ks[index] += effectiveWeight * value; });
      });
      if (totalWeight === 0) return null;
      return spectrumToXyz(ks.map(value => getRfromKS(value / totalWeight)));
    }

    function estimateReferenceTrust(entries) {
      if (!entries.length) return 0;
      return entries.reduce((sum, { pigment, fraction }) => sum + fraction * getReferenceTrust(pigment), 0);
    }

    function simulateMix(recipe, options = {}) {
      const entries = getRecipeEntries(recipe, options);
      if (!entries.length) return [255, 255, 255];
      // 11 点光谱 K-M 为主模型；任一支色浆缺实测光谱时整体回落到旧 3 通道
      // K/S 近似（fail-closed，不用部分光谱归一化）。kmRgb 仍保留为模型分歧
      // 指标 modelSpread 的对照，不再参与呈色。
      const xyz = mixSpectralXyz(entries);
      if (xyz) return xyzToRgb(...xyz);
      return simulateMixKsRgb(entries);
    }

    function calculateHidingAlpha(recipe, coats = 2, options = {}) {
      return hidingAlpha(opticalDepthFor(getRecipeEntries(recipe, options)), coats);
    }

    function opticalDepthFor(entries) {
      let opticalLoad = 0;
      entries.forEach(({ pigment, gramsPerLiter, fraction }) => {
        const load = Math.max(0, gramsPerLiter);
        const hiding = (pigment.hidingPower || 60) / 100;
        const tint = Math.sqrt(Math.max(0.05, pigment.colorStrength || 1));
        const ciScatterBoost = { PW6: 1.55, PBk7: 1.35, PR101: 1.25, PY42: 1.18, PG7: 1.06 }[pigment.ci] || 1.0;
        const whiteBoost = pigment === catalog.W064 ? 1.28 : 1.0;
        const blackBoost = pigment === catalog.BK7H ? 1.15 : 1.0;
        opticalLoad += load * hiding * tint * getPigmentLoadFactor(pigment) * ciScatterBoost * whiteBoost * blackBoost * (0.65 + 0.35 * fraction);
      });
      return opticalLoad / 52;
    }

    function hidingAlpha(opticalDepth, coats) {
      return Math.max(0, Math.min(0.995, 1 - Math.exp(-opticalDepth * coats)));
    }

    function blendLinear(topRgb, substrateRgb, alpha) {
      return topRgb.map((channel, index) => {
        const top = srgbToLinear(channel / 255);
        const bottom = srgbToLinear(substrateRgb[index] / 255);
        return linearToRgbFloat(top * alpha + bottom * (1 - alpha));
      });
    }

    function overSubstrate(topRgb, spectralXyz, substrateRgb, alpha) {
      if (!spectralXyz) {
        const rgb = blendLinear(topRgb, substrateRgb, alpha);
        return { rgb, lab: rgbToLab(...rgb), alpha, topRgb };
      }
      // Blend the coating and substrate in linear XYZ. A display can clip a spectral
      // colour, so derive its Lab and its preview separately from this same prediction.
      const background = substrateRgb.every(channel => channel === 0) ? BLACK_XYZ
        : substrateRgb.every(channel => channel === 255) ? D65_WHITE_XYZ : ColorCore.rgbToXyz(...substrateRgb);
      const xyz = spectralXyz.map((channel, i) => channel * alpha + background[i] * (1 - alpha));
      return { rgb: xyzToRgb(...xyz), lab: ColorCore.xyzToLab(...xyz), alpha, topRgb };
    }

    function simulateOverSubstrate(recipe, substrateRgb = BLACK_SUBSTRATE_RGB, coats = 2, options = {}) {
      const entries = getRecipeEntries(recipe, options);
      const xyz = mixSpectralXyz(entries);
      const topRgb = xyz ? xyzToRgb(...xyz) : simulateMixKsRgb(entries);
      return overSubstrate(topRgb, xyz, substrateRgb, hidingAlpha(opticalDepthFor(entries), coats));
    }

    function resolveTargetColor(targetColor) {
      const targetHex = typeof targetColor === 'string' ? targetColor : targetColor?.hex;
      const targetRgb = hexToRgb(targetHex || '#FFFFFF') || [255, 255, 255];
      const embeddedLab = typeof targetColor === 'object' ? targetColor?.targetLab : null;
      const targetLab = Array.isArray(embeddedLab) && embeddedLab.length === 3 && embeddedLab.every(Number.isFinite)
        ? embeddedLab.map(Number)
        : rgbToLab(...targetRgb);
      return { targetRgb, targetLab, targetLabSource: embeddedLab ? 'qtcLab' : 'hexFallback' };
    }

    function evaluateRecipe(recipe, targetColor, options = {}) {
      const entries = getRecipeEntries(recipe, options);
      const { targetRgb, targetLab, targetLabSource } = resolveTargetColor(targetColor);
      const kmRgb = simulateMixKsRgb(entries);
      const spectralXyz = mixSpectralXyz(entries);
      const referenceRgb = spectralXyz ? xyzToRgb(...spectralXyz) : null;
      const referenceTrust = referenceRgb ? estimateReferenceTrust(entries) : 0;
      const topRgb = referenceRgb || kmRgb;
      const topLab = spectralXyz ? ColorCore.xyzToLab(...spectralXyz) : rgbToLab(...topRgb);
      const depth = opticalDepthFor(entries);
      const single = overSubstrate(topRgb, spectralXyz, BLACK_SUBSTRATE_RGB, hidingAlpha(depth, 1));
      const double = overSubstrate(topRgb, spectralXyz, BLACK_SUBSTRATE_RGB, hidingAlpha(depth, 2));
      const doubleWhite = overSubstrate(topRgb, spectralXyz, WHITE_SUBSTRATE_RGB, double.alpha);
      const singleLab = single.lab;
      const doubleLab = double.lab;
      const doubleWhiteLab = doubleWhite.lab;
      const dE = deltaE2000(targetLab, doubleLab);
      const singleDE = deltaE2000(targetLab, singleLab);
      const whiteDE = deltaE2000(targetLab, doubleWhiteLab);
      const topDE = deltaE2000(targetLab, topLab);
      const substrateShift = deltaE2000(doubleLab, doubleWhiteLab);
      const modelSpread = referenceRgb ? deltaE2000(topLab, rgbToLab(...kmRgb)) : 0;
      const familySpectralCoverage = FamilySpectra
        ? FamilySpectra.summarizeCoverage(entries.map(({ pigment, fraction }) => ({ ci: pigment.ci, fraction })))
        : null;
      const colorClose = dE <= TWO_COAT_PASS_DE && double.alpha >= 0.96 && substrateShift <= 3.0;
      const colorUsable = dE <= TWO_COAT_WARNING_DE && double.alpha >= 0.92 && substrateShift <= 7.0;
      let grade = 'fail';
      if (colorClose) {
        if (singleDE <= TWO_COAT_PASS_DE && single.alpha >= 0.96 && substrateShift <= 2.0 && modelSpread <= 8.0) {
          grade = 'excellent';
        } else {
          grade = modelSpread <= 12.0 ? 'pass' : 'warning';
        }
      } else if (colorUsable) {
        grade = 'warning';
      }
      return { targetRgb, targetLab, targetLabSource, topRgb, topLab, kmRgb, referenceRgb, single, double, doubleWhite, dE, singleDE, whiteDE, topDE, substrateShift, modelSpread, referenceTrust, familySpectralCoverage, provenance: LEGACY_SCREENING_PROVENANCE, grade };
    }

    function normalizeRecipe(recipe) {
      const merged = {};
      Object.entries(recipe || {}).forEach(([rawCode, rawValue]) => {
        const code = resolvePaintCode(rawCode);
        const value = Math.max(0, Number(rawValue) || 0);
        if (!catalog[code] || value <= 0) return;
        merged[code] = (merged[code] || 0) + value;
      });
      const sum = Object.values(merged).reduce((total, value) => total + value, 0);
      if (sum <= 0) return {};
      Object.keys(merged).forEach(code => { merged[code] = merged[code] / sum * 100; });
      return merged;
    }

    function cleanRecipe(recipe, minPercent = 0.08) {
      const normalized = normalizeRecipe(recipe);
      Object.keys(normalized).forEach(code => {
        if (normalized[code] < minPercent) delete normalized[code];
      });
      return normalizeRecipe(normalized);
    }

    function recipePercentToGpl(recipePercent) {
      const normalized = normalizeRecipe(recipePercent);
      return Object.fromEntries(Object.entries(normalized).map(([code, percent]) => [
        code,
        percent / 100 * CANDIDATE_SEARCH_POLICY.totalGpl
      ]));
    }

    function recipeGplToPercent(recipeGpl) {
      return normalizeRecipe(recipeGpl);
    }

    function circularHueDistance(left, right) {
      const difference = Math.abs(left - right) % 360;
      return Math.min(difference, 360 - difference);
    }

    function objectiveForRecipe(recipe, targetColor) {
      const normalized = normalizeRecipe(recipe);
      if (!Object.keys(normalized).length) return Infinity;
      const evaluation = evaluateRecipe(normalized, targetColor, { totalGramsPerLiter: TOTAL_PIGMENT_PER_LITER });
      const activeCount = Object.values(normalized).filter(value => value > 0.25).length;
      const tinyCount = Object.values(normalized).filter(value => value > 0.05 && value <= 0.8).length;
      const hidingPenalty = Math.max(0, 0.965 - evaluation.double.alpha) * 18;
      const substratePenalty = Math.max(0, evaluation.substrateShift - 2.0) * 0.65;
      const complexityPenalty = Math.max(0, activeCount - 5) * 0.45 + Math.max(0, tinyCount - 1) * 0.12;
      const topColorPenalty = Math.max(0, evaluation.topDE - 4.5) * 0.32;
      const modelPenalty = Math.max(0, evaluation.modelSpread - 5.5) * 0.26;
      const confidencePenalty = Math.max(0, 0.58 - evaluation.referenceTrust) * 1.4;
      return evaluation.dE + hidingPenalty + substratePenalty + complexityPenalty + topColorPenalty + modelPenalty + confidencePenalty;
    }

    function boundedMetric(value, scale, maximum) {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) return maximum;
      return Math.min(maximum, Math.max(0, Math.round(numeric * scale)));
    }

    function candidateMetricScore(evaluation, activeCount) {
      const feasibilityPenalty = candidateFeasibilityTier({
        hidingAlpha: evaluation?.double?.alpha,
        substrateShift: evaluation?.substrateShift
      }) * 1000000000000000;
      const twoCoatDe = boundedMetric(evaluation?.dE, 100, 9999);
      const modelSpread = boundedMetric(evaluation?.modelSpread, 10, 999);
      const substrateShift = boundedMetric(evaluation?.substrateShift, 10, 999);
      const referenceTrustPenalty = Math.min(1000, Math.max(0, Math.round((1 - Math.min(1, Math.max(0, Number(evaluation?.referenceTrust) || 0))) * 1000)));
      const activeCountPenalty = Math.min(99, Math.max(0, Math.round(Number(activeCount) || 0)));
      return feasibilityPenalty
        + twoCoatDe * 100000000000
        + modelSpread * 100000000
        + substrateShift * 100000
        + referenceTrustPenalty * 100
        + activeCountPenalty;
    }

    function candidateFeasibilityTier(metrics) {
      const alpha = Number(metrics?.hidingAlpha);
      const substrateShift = Number(metrics?.substrateShift);
      if (alpha >= 0.96 && substrateShift <= 3.0) return 0;
      return 1;
    }

    function compareRecommendedCandidates(left, right) {
      return candidateFeasibilityTier(left.metrics) - candidateFeasibilityTier(right.metrics)
        || Number(left.score) - Number(right.score)
        || String(left.supportKey).localeCompare(String(right.supportKey));
    }

    function addLightnessSupport(recipe, targetL, chroma) {
      const output = { ...recipe };
      const currentSum = Object.values(output).reduce((sum, value) => sum + value, 0);
      let white = Math.max(0, (targetL - 45) * 1.05);
      let black = Math.max(0, (42 - targetL) * 0.65);
      if (targetL > 78) white += 18;
      if (targetL < 25) black += 12;
      if (chroma < 12) {
        white += Math.max(0, targetL - 35) * 0.55;
        black += Math.max(0, 55 - targetL) * 0.22;
      }
      const support = Math.min(86, white + black);
      const chromaScale = currentSum > 0 ? Math.max(12, 100 - support) / currentSum : 1;
      Object.keys(output).forEach(code => { output[code] *= chromaScale; });
      if (white > 0) output.W064 = (output.W064 || 0) + white;
      if (black > 0) output.BK7H = (output.BK7H || 0) + black;
      return normalizeRecipe(output);
    }

    function buildSeedRecipes(targetLab, existingRecipe) {
      const [targetL, targetA, targetB] = targetLab;
      const targetHue = Math.atan2(targetB, targetA) * 180 / Math.PI;
      const hue = targetHue < 0 ? targetHue + 360 : targetHue;
      const chroma = Math.sqrt(targetA * targetA + targetB * targetB);
      const chromatic = Object.entries(catalog)
        .filter(([code]) => code !== 'W064' && code !== 'BK7H')
        .map(([code, pigment]) => ({ code, score: circularHueDistance(hue, pigment.hue), pigment }))
        .sort((left, right) => left.score - right.score);
      const seeds = [];
      if (existingRecipe) seeds.push(normalizeRecipe(existingRecipe));
      seeds.push(addLightnessSupport({}, targetL, chroma));
      chromatic.slice(0, 6).forEach(({ code }) => { seeds.push(addLightnessSupport({ [code]: 100 }, targetL, chroma)); });
      for (let index = 0; index < Math.min(5, chromatic.length - 1); index += 1) {
        const first = chromatic[index];
        const second = chromatic[index + 1];
        seeds.push(addLightnessSupport({ [first.code]: 65, [second.code]: 35 }, targetL, chroma));
        seeds.push(addLightnessSupport({ [first.code]: 35, [second.code]: 65 }, targetL, chroma));
      }
      if (chroma < 14) {
        seeds.push(normalizeRecipe({ W064: Math.max(1, targetL), BK7H: Math.max(1, 100 - targetL) }));
        seeds.push(normalizeRecipe({ W064: targetL * 0.9, BK7H: (100 - targetL) * 0.6, Y42S: 4, B150S: 2 }));
      }
      seeds.push(normalizeRecipe({ W064: 78, Y74S: 16, Y83S: 6 }));
      seeds.push(normalizeRecipe({ R254D: 45, '073': 30, Y83S: 15, W064: 10 }));
      seeds.push(normalizeRecipe({ B150S: 45, B153S: 30, W064: 20, BK7H: 5 }));
      seeds.push(normalizeRecipe({ G7: 48, Y74S: 28, W064: 20, BK7H: 4 }));
      return seeds.filter(recipe => Object.keys(recipe).length);
    }

    function twoCoatProposalScore(recipe, targetColor) {
      const evaluation = evaluateRecipe(recipe, targetColor, { totalGramsPerLiter: TOTAL_PIGMENT_PER_LITER });
      return candidateMetricScore(evaluation, Object.values(recipe).filter(value => value > 0.25).length);
    }

    function refineObjectiveSeedProposal(seedRecipe, targetColor) {
      const codes = Object.keys(catalog);
      let best = normalizeRecipe(seedRecipe);
      let bestScore = objectiveForRecipe(best, targetColor);
      let step = 14;
      while (step >= 0.08) {
        let improved = false;
        for (const from of codes) {
          if ((best[from] || 0) <= 0.01) continue;
          for (const to of codes) {
            if (from === to) continue;
            const shift = Math.min(step, best[from] || 0);
            if (shift <= 0) continue;
            const candidate = { ...best };
            candidate[from] = (candidate[from] || 0) - shift;
            candidate[to] = (candidate[to] || 0) + shift;
            const normalized = normalizeRecipe(candidate);
            const score = objectiveForRecipe(normalized, targetColor);
            if (score + 0.0001 < bestScore) {
              best = normalized;
              bestScore = score;
              improved = true;
            }
          }
        }
        if (!improved) step *= 0.58;
      }
      const canonical = cleanRecipe(best, 0.05);
      Object.keys(canonical).forEach(code => { canonical[code] = Math.round(canonical[code] * 100) / 100; });
      const recipe = normalizeRecipe(canonical);
      return { recipe, score: objectiveForRecipe(recipe, targetColor) };
    }

    function refineSeedProposal(seedRecipe, targetColor, scoreRecipe) {
      const codes = Object.keys(catalog);
      let best = normalizeRecipe(seedRecipe);
      let bestScore = scoreRecipe(best, targetColor);
      let step = 14;
      let passes = 0;
      while (step >= 0.08 && passes < 48) {
        passes += 1;
        let improved = false;
        for (const from of codes) {
          if ((best[from] || 0) <= 0.01) continue;
          for (const to of codes) {
            if (from === to) continue;
            const shift = Math.min(step, best[from] || 0);
            if (shift <= 0) continue;
            const candidate = { ...best };
            candidate[from] = (candidate[from] || 0) - shift;
            candidate[to] = (candidate[to] || 0) + shift;
            const normalized = normalizeRecipe(candidate);
            const score = scoreRecipe(normalized, targetColor);
            if (score + 0.0001 < bestScore) {
              best = normalized;
              bestScore = score;
              improved = true;
            }
          }
        }
        if (!improved) step *= 0.58;
      }
      return { recipe: cleanRecipe(best), score: bestScore };
    }

    // All stages, including continuous seed refinement, must see the same available pigments.
    const stockedPaints = Object.fromEntries(Object.entries(catalog)
      .filter(([, pigment]) => pigment.purchaseStatus !== 'pending_purchase'));
    const hasPendingPaints = Object.keys(stockedPaints).length < Object.keys(catalog).length;
    let stockedRuntime;
    let supportSampler;
    let paletteSignature;

    function getStockedPaletteSignature() {
      if (paletteSignature !== undefined) return paletteSignature;
      const inputs = Object.keys(stockedPaints).sort().map(code => {
        const paint = paintCatalog[code];
        return [code, paint, FamilySpectra?.PROFILES[paint.ci]?.reflectance || null];
      });
      const text = JSON.stringify([CANDIDATE_SEARCH_POLICY, inputs]);
      let hash = 2166136261;
      for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
      paletteSignature = (hash >>> 0).toString(16).padStart(8, '0');
      return paletteSignature;
    }

    function evaluateGridRecipe(recipeGpl, targetColor) {
      const evaluation = evaluateRecipe(recipeGplToPercent(recipeGpl), targetColor, { totalGramsPerLiter: CANDIDATE_SEARCH_POLICY.totalGpl });
      return {
        score: candidateMetricScore(evaluation, Object.keys(recipeGpl).length),
        dE: evaluation.dE,
        hidingAlpha: evaluation.double.alpha,
        modelSpread: evaluation.modelSpread,
        substrateShift: evaluation.substrateShift,
        referenceTrust: evaluation.referenceTrust,
        provenance: LEGACY_SCREENING_PROVENANCE,
        grade: evaluation.grade
      };
    }

    function formatCandidate(candidate, index) {
      const recipeGpl = { ...candidate.recipe };
      return {
        ...candidate,
        id: `model-candidate-${index + 1}`,
        recipeGpl,
        recipePercent: recipeGplToPercent(recipeGpl),
        recipeMlPerL: recipeGplToMlPerL(recipeGpl),
        activeCount: Object.keys(recipeGpl).length,
        minDoseGpl: Math.min(...Object.values(recipeGpl))
      };
    }

    function feasibleStockRecipe(recipe) {
      if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) return false;
      const entries = Object.entries(recipe);
      const policy = CANDIDATE_SEARCH_POLICY;
      return entries.length > 0 && entries.length <= policy.maxActive &&
        entries.every(([code, dose]) => Object.hasOwn(stockedPaints, code) && Number.isFinite(dose) &&
          dose >= policy.minActiveGpl && Number.isInteger(dose / policy.gridGpl)) &&
        entries.reduce((sum, [, dose]) => sum + dose, 0) === policy.totalGpl;
    }

    function lookupReviewedCandidate(index, target) {
      if (index?.format !== 1 || index.palette !== getStockedPaletteSignature() ||
        index.policy?.validationN !== 8192 || index.policy?.minJoint3 !== 7783) return null;
      const row = index.colors?.[target?.code];
      if (!row || !Array.isArray(row.lab) || row.lab.length !== 3 || target.targetLab?.length !== 3 ||
        !row.lab.every((value, i) => value === target.targetLab[i]) || !feasibleStockRecipe(row.recipe)) return null;
      if (![row.primary, row.secondary, row.p95Worst].every(value => Number.isFinite(value) && value >= 0) ||
        ![row.joint3, row.joint6, row.stable].every(value => Number.isInteger(value) && value >= 0) ||
        row.joint3 > row.joint6 || row.joint6 > row.stable || row.stable > index.policy.validationN) return null;
      const metrics = evaluateGridRecipe(row.recipe, target);
      if (Math.abs(metrics.dE - row.primary) > 1e-7) return null;
      return { ...formatCandidate({ recipe: row.recipe, metrics, score: metrics.score,
        modelOnly: true, supportKey: RecipeSearch.recipeSupportKey(row.recipe) }, 0),
        id: 'reviewed', simulationReview: row };
    }

    // Restore only feasible recipes from the shipped stocked-palette index.
    // Re-evaluate at full precision and fall back to a new search on any mismatch.
    function lookupStockedCandidates(index, target) {
      if (!index || index.format !== 1 || index.searchRevision !== STOCK_SEARCH_REVISION ||
        index.palette !== getStockedPaletteSignature()) return null;
      if (!target || !index.colors || !Object.hasOwn(index.colors, target.code)) return null;
      const record = index.colors[target.code];
      if (!record || !Array.isArray(record.lab) || record.lab.length !== 3 ||
        !Array.isArray(target.targetLab) || target.targetLab.length !== 3 ||
        !target.targetLab.every((value, i) => value === record.lab[i]) ||
        JSON.stringify(target.baseRecipe || null) !== JSON.stringify(record.preset || null)) return null;
      const rows = record.candidates;
      const policy = CANDIDATE_SEARCH_POLICY;
      if (!Array.isArray(rows) || rows.length !== policy.candidateCount) return null;
      const result = [];
      for (const row of rows) {
        if (!Array.isArray(row) || row.length !== 2 || !row[0] || typeof row[0] !== 'object') return null;
        const [recipe, expectedScore] = row;
        if (!feasibleStockRecipe(recipe)) return null;
        const metrics = evaluateGridRecipe(recipe, target);
        if (metrics.score !== expectedScore) return null;
        const candidate = formatCandidate({ recipe: { ...recipe }, metrics, score: metrics.score,
          modelOnly: true, supportKey: RecipeSearch.recipeSupportKey(recipe) }, result.length);
        if (result.some(item => item.supportKey === candidate.supportKey) ||
          (result.length && compareRecommendedCandidates(result[result.length - 1], candidate) > 0)) return null;
        result.push(candidate);
      }
      return result;
    }

    function generateCandidates(targetColor, options = {}) {
      if (hasPendingPaints && options.includePendingPurchase !== true) {
        if (!Object.keys(stockedPaints).length) return [];
        if (!stockedRuntime) stockedRuntime = create({ ...dependencies, paintCatalog: stockedPaints });
        return stockedRuntime.generateCandidates(targetColor);
      }
      const targetLab = resolveTargetColor(targetColor).targetLab;
      const seedRecipes = buildSeedRecipes(targetLab, targetColor?.baseRecipe);
      const objectiveSeedProposal = seedRecipes.reduce((bestProposal, seedRecipe) => {
        const proposal = refineObjectiveSeedProposal(seedRecipe, targetColor);
        return proposal.score < bestProposal.score ? proposal : bestProposal;
      }, { recipe: null, score: Infinity });
      const twoCoatSeedProposal = seedRecipes.reduce((bestProposal, seedRecipe) => {
        const proposal = refineSeedProposal(seedRecipe, targetColor, twoCoatProposalScore);
        return proposal.score < bestProposal.score ? proposal : bestProposal;
      }, { recipe: null, score: Infinity });
      const seeds = seedRecipes.map(recipePercentToGpl);
      [objectiveSeedProposal, twoCoatSeedProposal].forEach(proposal => {
        if (proposal.recipe) seeds.push(recipePercentToGpl(proposal.recipe));
      });
      const evaluateCandidateGpl = recipeGpl => evaluateGridRecipe(recipeGpl, targetColor);
      const searchResults = RecipeSearch.searchCandidates({
        catalog,
        seeds,
        policy: CANDIDATE_SEARCH_POLICY,
        maxSupports: CANDIDATE_SEARCH_BOUNDS.maxSupports,
        maxRefinementSteps: CANDIDATE_SEARCH_BOUNDS.maxRefinementSteps,
        evaluate: evaluateCandidateGpl
      });
      const constrainedProposalCandidates = [objectiveSeedProposal, twoCoatSeedProposal]
        .filter(proposal => proposal.recipe)
        .map(proposal => {
          const recipe = RecipeSearch.canonicalizeDoseRecipe(recipePercentToGpl(proposal.recipe), CANDIDATE_SEARCH_POLICY);
          const metrics = evaluateCandidateGpl(recipe);
          return {
            recipe,
            supportKey: RecipeSearch.recipeSupportKey(recipe),
            metrics,
            score: metrics.score,
            modelOnly: true
          };
        });
      const mayReplace = (current, trial) => candidateFeasibilityTier(trial) < candidateFeasibilityTier(current)
        || trial.dE <= current.dE;
      const polish = (candidates, accept = mayReplace) => RecipeSearch.refineGridCandidates(
        candidates, catalog, evaluateCandidateGpl, CANDIDATE_SEARCH_POLICY, accept);
      const incumbents = polish([...searchResults, ...constrainedProposalCandidates]);
      if (!supportSampler) {
        supportSampler = RecipeSearch.createSupportSampler(catalog, CANDIDATE_SEARCH_POLICY, recipe => {
          // The two-coat Lab, opacity and substrate shift depend only on the
          // blend. Store them once per runtime and re-score shortlisted doses.
          const evaluation = evaluateRecipe(recipe, targetColor, { totalGramsPerLiter: CANDIDATE_SEARCH_POLICY.totalGpl });
          return { lab: evaluation.double.lab, spread: evaluation.modelSpread, penalty: Math.max(0, 0.96 - evaluation.double.alpha) * 180
            + Math.max(0, evaluation.substrateShift - 3) * 3 };
        });
      }
      if (!incumbents.length) return [];
      const reference = incumbents[0].metrics;
      const reliable = metrics => GRADE_ORDER[metrics.grade] <= GRADE_ORDER[reference.grade]
        && metrics.modelSpread <= reference.modelSpread;
      const rank = sample => deltaE2000(targetLab, sample.lab) + sample.penalty;
      const starts = supportSampler(rank, 9);
      // A close spectral match can disagree strongly with the three-channel
      // prediction. Give lower-disagreement starts a separate refinement path.
      const consistentStarts = supportSampler(sample => sample.spread <= reference.modelSpread ? rank(sample) : Infinity, 3);
      const refineStart = (recipe, accept) => {
        const metrics = evaluateCandidateGpl(recipe);
        const candidate = { recipe, supportKey: RecipeSearch.recipeSupportKey(recipe), metrics, score: metrics.score, modelOnly: true };
        return polish([candidate], accept);
      };
      const alternatives = starts.flatMap(recipe => refineStart(recipe, mayReplace));
      const stayReliable = (current, trial) => mayReplace(current, trial) && (!reliable(current) || reliable(trial));
      alternatives.push(...consistentStarts.flatMap(recipe => refineStart(recipe, stayReliable)));
      return RecipeSearch.selectImprovements(incumbents, alternatives, CANDIDATE_SEARCH_POLICY,
        (current, trial) => mayReplace(current, trial) && reliable(trial))
        .sort(compareRecommendedCandidates)
        .map(formatCandidate);
    }

    preparePigments();
    deepFreeze(catalog);

    return Object.freeze({
      catalog,
      provenance: LEGACY_SCREENING_PROVENANCE,
      constants: Object.freeze({ TOTAL_PIGMENT_PER_LITER, CANDIDATE_SEARCH_POLICY, CANDIDATE_SEARCH_BOUNDS, STOCK_SEARCH_REVISION, BLACK_SUBSTRATE_RGB, WHITE_SUBSTRATE_RGB }),
      preparePigments,
      resolvePaintCode,
      wetMassToVolumeMl,
      wetMassToVolumeMlOrNull,
      wetVolumeToMassG,
      recipeWetMassToVolumeMl,
      recipeWetMassToVolumeMlOrNull,
      recipeGplToMlPerL,
      getRecipeEntries,
      simulateMix,
      calculateHidingAlpha,
      simulateOverSubstrate,
      resolveTargetColor,
      evaluateRecipe,
      normalizeRecipe,
      cleanRecipe,
      recipePercentToGpl,
      recipeGplToPercent,
      objectiveForRecipe,
      candidateMetricScore,
      candidateFeasibilityTier,
      compareRecommendedCandidates,
      lookupStockedCandidates,
      lookupReviewedCandidate,
      getStockedPaletteSignature,
      buildSeedRecipes,
      refineObjectiveSeedProposal,
      refineSeedProposal,
      generateCandidates
    });
  }

  return Object.freeze({ create });
}));
