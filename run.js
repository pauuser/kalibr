// Прогоны сценариев, стресс-тестов, чувствительности и расчёт объёма пилота.
// Запуск: node run.js [число прогонов]  → results.json, results_scenarios.csv
const M = require('./model.js');
const fs = require('fs');
const R = +process.argv[2] || 300;
const SC = ['S0', 'S1', 'S2', 'S3'];
const q = (a, p) => M.quantile(a, p);

function stats(runs, base) {
  const f = (fn) => { const v = runs.map(fn).filter(x => x != null); return { med: q(v, .5), lo: q(v, .05), hi: q(v, .95) }; };
  const satW = [{ load: 2, rework: .8, routine: .6, role: .6 }, { load: 1, rework: .4, routine: .3, role: .3 }, { load: 3, rework: 1.2, routine: .9, role: .9 }];
  const sat = runs.map((r, i) => M.satisfaction(r, base[i], satW[0]));
  const satLo = runs.map((r, i) => Math.min(...satW.map(w => M.satisfaction(r, base[i], w))));
  const satHi = runs.map((r, i) => Math.max(...satW.map(w => M.satisfaction(r, base[i], w))));
  return {
    leadMedian: f(r => r.leadMedian), leadP85: f(r => r.leadP85),
    prodErrorsMonth: f(r => r.prodErrorsMonth), escapedReqMonth: f(r => r.escapedReqMonth), escapedCodeMonth: f(r => r.escapedCodeMonth),
    laborPerTask: f(r => r.laborPerTask), reworkPerTask: f(r => r.reworkPerTask), incidentPerTask: f(r => r.incidentPerTask),
    costPerTask: f(r => r.costPerTask),
    costNoIncident: f(r => r.costPerTask - r.incidentPerTask * 2000),
    overrideAccuracy: f(r => r.overrideAccuracy), overridePrecision: f(r => r.overridePrecision),
    aiShare: runs[0].aiShare,
    utilQA: f(r => r.util.qa), utilTL: f(r => r.util.tl), utilPO: f(r => r.util.po),
    peakQA: f(r => r.utilPeak.qa), peakTL: f(r => r.utilPeak.tl), peakPO: f(r => r.utilPeak.po),
    tlxQA: f(r => M.tlx(r)),
    satisfaction: { med: q(sat, .5), lo: q(satLo, .1), hi: q(satHi, .9) }
  };
}

function block(params) {
  const base = M.runMany('S0', params, R);
  const baseRef = M.runMany('S0', {}, R); // удовлетворённость считаем относительно текущего состояния
  const out = {};
  for (const s of SC) {
    const runs = s === 'S0' ? base : M.runMany(s, params, R);
    out[s] = stats(runs, baseRef);
  }
  return out;
}

const results = { reps: R, generated: new Date().toISOString(), scenarios: {}, stress: {}, decomposition: {}, sensitivity: [], power: {} };

// 1. Базовые сценарии
results.scenarios = block({});
for (const s of SC) { results.scenarios[s].title = M.SCENARIOS[s].title; results.scenarios[s].desc = M.SCENARIOS[s].desc; }

// 2. Стресс-тесты
const STRESS = {
  flow15: { label: 'Поток заявок ×1,5', params: { arrivals: 6 } },
  agentErr2: { label: 'Агенты ошибаются ×2', params: { agentErr: 2 } },
  bias: { label: 'Все ревьюеры с automation bias', params: { mixOverride: { bias: 1 } } },
  review15: { label: '+15 мин ревью на задачу', params: { reviewExtraMin: 15 } },
  peak: { label: 'Пик релиза: поток ×1,25, в релиз ×2', params: { arrivals: 5, releaseMult: 2 } }
};
for (const k in STRESS) { results.stress[k] = { label: STRESS[k].label, res: block(STRESS[k].params) }; }

// 3. Вклад компонентов Калибра
const base = M.runMany('S0', {}, R);
for (const [k, s, p] of [['matrix', 'S2', {}], ['matrix+training', 'S2', { training: true }], ['matrix+adaptive', 'S2', { adaptive: true }], ['full', 'S3', {}],
                         ['peak_matrix', 'S2', { arrivals: 5, releaseMult: 2 }], ['peak_matrix+adaptive', 'S2', { arrivals: 5, releaseMult: 2, adaptive: true }]]) {
  results.decomposition[k] = stats(M.runMany(s, p, R), base);
}

// 4. Чувствительность «Калибр полностью» (S3)
const R2 = Math.max(100, Math.floor(R / 2));
const baseS3 = M.runMany('S3', {}, R2);
const mid = { lead: M.mean(baseS3.map(r => r.leadMedian)), err: M.mean(baseS3.map(r => r.prodErrorsMonth)) };
results.sensitivityBase = mid;
const SENS = [
  ['Частота ошибок агента', 'agentErr', .5, 1.5],
  ['Чувствительность ревьюеров', 'sensShift', -.15, .15],
  ['Доля выборочной проверки HOTL', 'sampleOverride', .1, .6],
  ['Поток заявок в день', 'arrivals', 3, 6],
  ['Агент эскалирует свои ошибки (HITL)', 'hitlFlagDefect', .4, .8],
  ['Доп. минуты ревью на задачу', 'reviewExtraMin', 0, 15]
];
for (const [label, key, lo, hi] of SENS) {
  const a = M.runMany('S3', { [key]: lo }, R2), b = M.runMany('S3', { [key]: hi }, R2);
  results.sensitivity.push({ label, key, lo, hi,
    errLo: M.mean(a.map(r => r.prodErrorsMonth)), errHi: M.mean(b.map(r => r.prodErrorsMonth)),
    leadLo: M.mean(a.map(r => r.leadMedian)), leadHi: M.mean(b.map(r => r.leadMedian)) });
}

// 5. Объём пилота: мощность сравнения ручного (S0) и гибридного (S3) режима
function pool(s) { const r = M.runMany(s, {}, 40); return { leads: r.flatMap(x => x.leads), errRate: M.mean(r.map(x => x.prodErrorsMonth * (40 / 21) / x.tasks)) }; }
const P0 = pool('S0'), P3 = pool('S3');
function mwU(a, b) { // односторонний тест Манна–Уитни, нормальное приближение
  const all = a.map(v => [v, 0]).concat(b.map(v => [v, 1])).sort((x, y) => x[0] - y[0]);
  let rb = 0; all.forEach((x, i) => { if (x[1] === 1) rb += i + 1; });
  const n1 = a.length, n2 = b.length, U = rb - n2 * (n2 + 1) / 2, mu = n1 * n2 / 2, sd = Math.sqrt(n1 * n2 * (n1 + n2 + 1) / 12);
  return (U - mu) / sd; // отрицательное — b меньше
}
const rng = (() => { let a = 12345; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; })();
const draw = (arr, n) => Array.from({ length: n }, () => arr[Math.floor(rng() * arr.length)]);
results.power.lead = [];
for (const n of [5, 10, 15, 20, 30, 40, 60]) {
  let hit = 0; const T = 2000;
  for (let t = 0; t < T; t++) if (mwU(draw(P0.leads, n), draw(P3.leads, n)) < -1.645) hit++;
  results.power.lead.push({ n, power: hit / T });
}
// для ошибок в production: биномиальная аппроксимация, α=0,05 односторонний, мощность 80%
const p0 = P0.errRate, p1 = P3.errRate, pb = (p0 + p1) / 2;
const nErr = Math.ceil(Math.pow(1.645 * Math.sqrt(2 * pb * (1 - pb)) + 0.842 * Math.sqrt(p0 * (1 - p0) + p1 * (1 - p1)), 2) / Math.pow(p0 - p1, 2));
results.power.errors = { p0, p1, nPerArm: nErr };
// для Override Accuracy на контрольных задачах: точность оценки ±10 п.п. при 95%
results.power.oaControl = { note: 'Контрольные советы с подложенными ошибками', nWrongAdvicePer10pp: Math.ceil(1.96 * 1.96 * .8 * .2 / (.1 * .1)) };

fs.writeFileSync('results.json', JSON.stringify(results, null, 1));
const rows = [['Сценарий', 'Медиана времени, ч', 'Ошибки в prod / мес', 'Override Accuracy', 'Трудозатраты, ч/задачу', 'Стоимость, ₽/задачу', 'Пиковая загрузка TechLead', 'NASA-TLX QA (прокси)', 'Удовлетворённость (прокси)', 'Доля работы с ИИ']];
for (const s of SC) { const x = results.scenarios[s];
  rows.push([s + ' ' + x.title, x.leadMedian.med.toFixed(2), x.prodErrorsMonth.med.toFixed(1), x.overrideAccuracy.med == null ? '—' : x.overrideAccuracy.med.toFixed(2), x.laborPerTask.med.toFixed(2), x.costPerTask.med.toFixed(0), x.peakTL.med.toFixed(2), x.tlxQA.med.toFixed(0), x.satisfaction.med.toFixed(1), (x.aiShare * 100).toFixed(0) + '%']); }
fs.writeFileSync('results_scenarios.csv', '﻿' + rows.map(r => r.join(';')).join('\n'));
console.log('done', R);
