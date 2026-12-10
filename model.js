/*
 * Калибр-Симулятор — модель симуляционного пилота гибридной MAS-команды Track Tracker (MWS).
 * Один файл используется и в прогонах (node run.js), и в интерактивном демо (браузер).
 *
 * Единица времени — рабочий час. 1 день = 8 рабочих часов. Горизонт — 8 недель (40 рабочих дней),
 * недели 4 и 8 — подготовка релиза (поток заявок ×1.5).
 * Каждая заявка — небольшое изменение фильтра Track Tracker, проходящее 10 операций матрицы «Калибра».
 */
(function (root) {
  'use strict';

  // ---------- 10 операций матрицы (слайд 11 презентации) ----------
  // h — ручные трудозатраты, ч (сумма 1,48 ч ≈ 28 ч / 20 задач из расчёта на слайде 8)
  // kind: req — ошибка требований; code — ошибка кода/доступа; test — слабые тесты;
  //       gate_test — ложный «зелёный»; gate_review — допуск; kb — запись правила
  // inspect — какие скрытые дефекты операция может обнаружить «выше по течению» и с какой базовой вероятностью
  var OPS = [
    { id: 1, name: 'Уточнить запрос', role: 'analyst', F: .50, C: .40, W: .45, aff: .48, h: .15, kind: 'req', deps: [] },
    { id: 2, name: 'Найти действующее правило', role: 'analyst', F: .80, C: .35, W: .20, aff: .79, h: .12, kind: 'req', deps: [1] },
    { id: 3, name: 'Решение по архиву', role: 'po', F: .40, C: .60, W: .80, aff: .26, h: .15, kind: 'req', deps: [2], inspect: { req: .50 } },
    { id: 4, name: 'Утвердить критерии приёмки', role: 'po', F: .60, C: .50, W: .55, aff: .53, h: .10, kind: 'req', deps: [3], inspect: { req: .30 } },
    { id: 5, name: 'Черновик патча', role: 'dev', F: .70, C: .55, W: .30, aff: .73, h: .35, kind: 'code', deps: [4] },
    { id: 6, name: 'Разобрать влияние на доступ', role: 'tl', F: .50, C: .70, W: .75, aff: .49, h: .10, kind: 'code', deps: [5], inspect: { code: .35 } },
    { id: 7, name: 'Подготовить тесты', role: 'qa', F: .70, C: .45, W: .30, aff: .72, h: .18, kind: 'test', deps: [4] },
    { id: 8, name: 'Запустить базовые тесты', role: 'qa', F: .90, C: .30, W: .10, aff: .84, h: .10, kind: 'gate_test', deps: [6, 7], machine: .20 },
    { id: 9, name: 'Допустить патч к выпуску', role: 'tl', F: .75, C: .60, W: .70, aff: .60, h: .15, kind: 'gate_review', deps: [8], inspect: { code: .55, req: .25 } },
    { id: 10, name: 'Опубликовать правило', role: 'analyst', F: .85, C: .30, W: .30, aff: .70, h: .08, kind: 'kb', deps: [9] }
  ];

  var ROLES = {
    analyst: { label: 'Аналитики', people: 3, share: .40, wait: .15 },
    po:      { label: 'PO', people: 1, share: .35, wait: .40 },
    dev:     { label: 'Разработчики', people: 9, share: .25, wait: .15 },
    tl:      { label: 'TechLead', people: 1, share: .35, wait: .35 },
    qa:      { label: 'QA Auto', people: 2, share: .35, wait: .25 }
  };
  function capacity(role) { var r = ROLES[role]; return r.people * r.share * 8; } // ч/день на этот поток

  // Профили уместного доверия (Schemmer et al., 2023): sens = P(отклонить ошибочный совет), spec = P(принять верный)
  var PROFILES = {
    calibrated: { label: 'Калиброванное доверие', sens: .80, spec: .92 },
    bias:       { label: 'Automation bias', sens: .50, spec: .98 },
    aversion:   { label: 'Algorithm aversion', sens: .85, spec: .65 }
  };
  var PEER_SENS = .70; // человек проверяет работу человека

  var MODES = ['MAN', 'HAM', 'HIC', 'HITL', 'HOTL', 'HOOTL'];

  // ---------- Сценарии ----------
  var SCENARIOS = {
    S0: {
      key: 'S0', title: 'Как сейчас',
      desc: 'Люди выполняют операции, ИИ — пассивный помощник (HAM) в 4 операциях.',
      modes: { 1: 'HAM', 2: 'MAN', 3: 'MAN', 4: 'MAN', 5: 'HAM', 6: 'MAN', 7: 'HAM', 8: 'HAM', 9: 'MAN', 10: 'MAN' },
      sample: 0, overhead: 0, mix: { calibrated: .5, bias: .3, aversion: .2 },
      kb: false, adaptive: false, training: false, harness: false, clarity: 0, identity: 0
    },
    S1: {
      key: 'S1', title: 'Наивный гибрид',
      desc: 'Агенты выполняют все операции, люди выборочно надзирают (HOTL) и следят за потоком логов.',
      modes: { 1: 'HOTL', 2: 'HOTL', 3: 'HOTL', 4: 'HOTL', 5: 'HOTL', 6: 'HOTL', 7: 'HOTL', 8: 'HOTL', 9: 'HOTL', 10: 'HOTL' },
      sample: .15, overhead: .08, mix: { calibrated: .5, bias: .3, aversion: .2 },
      kb: false, adaptive: false, training: false, harness: true, clarity: -.3, identity: -.3
    },
    S2: {
      key: 'S2', title: 'Калибр: только матрица',
      desc: 'Режимы по матрице делегирования, журнал решений, точки синхронизации вместо потока логов.',
      modes: { 1: 'HITL', 2: 'HITL', 3: 'HIC', 4: 'HIC', 5: 'HITL', 6: 'HIC', 7: 'HITL', 8: 'HOTL', 9: 'HIC', 10: 'HIC' },
      sample: .30, overhead: .02, mix: { calibrated: .70, bias: .15, aversion: .15 },
      kb: true, adaptive: false, training: false, harness: true, clarity: .3, identity: 0
    },
    S3: {
      key: 'S3', title: 'Калибр полностью',
      desc: 'Матрица + допуск к ревью через обучение на ошибочных советах + переключение режимов в пик релиза.',
      modes: { 1: 'HITL', 2: 'HITL', 3: 'HIC', 4: 'HIC', 5: 'HITL', 6: 'HIC', 7: 'HITL', 8: 'HOTL', 9: 'HIC', 10: 'HIC' },
      sample: .30, overhead: .02, mix: { calibrated: .70, bias: .15, aversion: .15 },
      kb: true, adaptive: true, training: true, harness: true, clarity: .3, identity: .2
    }
  };

  // ---------- Общие параметры (все — допущения, кроме отмеченных «кейс») ----------
  var DEFAULTS = {
    days: 40, arrivals: 4.0,           // заявок в день (≈84 в месяц)
    releaseWeeks: [4, 8], releaseMult: 1.5,
    agentErr: 1.0,                      // множитель ошибок агента (стресс-тест)
    reviewExtraMin: 0,                  // дополнительные минуты ревью на задачу (стресс-тест, как на слайде 8)
    mixOverride: null,                  // принудительный профиль ревьюеров
    sampleOverride: null,
    rate: 2000, callCost: 15, harnessPerTask: 75, // ₽ (слайд 8)
    fatiguePenalty: .35,
    hitlFlagDefect: .60, hitlFlagFalse: .15,
    fixFail: .10,
    seed: 1
  };

  // ---------- RNG ----------
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function makeRng(seed) {
    var u = mulberry32(seed);
    var r = function () { return u(); };
    r.exp = function (mean) { return -Math.log(1 - u()) * mean; };
    r.norm = function () { var a = u() || 1e-9, b = u(); return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * b); };
    r.logn = function (med, s) { return med * Math.exp(s * r.norm()); };
    r.pois = function (l) { var L = Math.exp(-l), k = 0, p = 1; do { k++; p *= u(); } while (p > L); return k - 1; };
    r.pick = function (mix) { var x = u(), c = 0, k; for (k in mix) { c += mix[k]; if (x < c) return k; } return k; };
    return r;
  }

  // ---------- Вероятности ошибок ----------
  var KIND_W = { req: .8, code: 2.7, test: 1, gate_test: 1, gate_review: 1, kb: 1 }; // ошибки требований реже доходят до кода, ошибки кода чаще
  function pHuman(op) { return (.012 + .055 * op.C + .035 * op.W) * KIND_W[op.kind]; }
  function pAgent(op, P) { return Math.min(.95, (.01 + .20 * Math.pow(1 - op.aff, 1.5) + .08 * op.W) * KIND_W[op.kind] * P.agentErr); }
  function agentTime(op) { return op.id === 5 ? .10 : .04; }
  function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }

  // ---------- Симуляция одного сценария ----------
  function simulate(scenKey, params) {
    var S0_ = SCENARIOS[scenKey], S = {}, k;
    for (k in S0_) S[k] = S0_[k];
    if (params && params.adaptive !== undefined) S.adaptive = params.adaptive;
    if (params && params.training !== undefined) S.training = params.training;
    var P = {};
    for (k in DEFAULTS) P[k] = DEFAULTS[k];
    for (k in (params || {})) if (params[k] !== undefined) P[k] = params[k];
    var modes = (P.modesOverride) ? P.modesOverride : S.modes;
    var mix = P.mixOverride || S.mix;
    var sampleBase = P.sampleOverride != null ? P.sampleOverride : S.sample;
    var rng = makeRng(P.seed * 7919 + scenKey.charCodeAt(1));

    var res = {
      tasks: 0, lead: [], escaped: 0, escapedReq: 0, escapedCode: 0,
      hours: { analyst: 0, po: 0, dev: 0, tl: 0, qa: 0 }, routineHours: 0, reworkHours: 0, incidentHours: 0,
      agentCalls: 0, TP: 0, FN: 0, FP: 0, TN: 0, agentDefects: 0,
      utilDays: { analyst: [], po: [], dev: [], tl: [], qa: [] }, daily: []
    };
    var kbStale = .3; // доля устаревших правил в базе в начале

    var util = { analyst: .3, po: .3, dev: .3, tl: .3, qa: .3 };

    for (var d = 0; d < P.days; d++) {
      var week = Math.floor(d / 5) + 1;
      var release = P.releaseWeeks.indexOf(week) >= 0;
      var n = rng.pois(P.arrivals * (release ? P.releaseMult : 1));
      var dayHours, dayRes, pass, seedState;
      // Два прохода: загрузка дня влияет на ожидание и внимательность проверок
      var est = { analyst: util.analyst, po: util.po, dev: util.dev, tl: util.tl, qa: util.qa };
      var dayStart = rng(); // фиксируем случайность дня для обоих проходов
      for (pass = 0; pass < 2; pass++) {
        var dr = makeRng(Math.floor(dayStart * 1e9) + 17);
        dayHours = { analyst: 0, po: 0, dev: 0, tl: 0, qa: 0 };
        dayRes = [];
        for (var i = 0; i < n; i++) dayRes.push(simTask(dr, P, S, modes, mix, sampleBase, est, release, dayHours, kbStale));
        var newEst = {};
        for (var r in dayHours) newEst[r] = .5 * util[r] + .5 * dayHours[r] / capacity(r); // перенос части очереди со вчера
        est = newEst;
      }
      // фиксация результатов дня
      for (var j = 0; j < dayRes.length; j++) {
        var t = dayRes[j];
        res.tasks++; res.lead.push(t.lead);
        res.escaped += t.escReq + t.escCode; res.escapedReq += t.escReq; res.escapedCode += t.escCode;
        res.routineHours += t.routine; res.incidentHours += t.incident; res.reworkHours += t.rework; res.agentCalls += t.calls;
        res.TP += t.TP; res.FN += t.FN; res.FP += t.FP; res.TN += t.TN; res.agentDefects += t.agentDefects;
        if (S.kb) kbStale = clamp(kbStale * .97 + (t.kbMiss ? .02 : 0), .03, .5);
      }
      for (var rr in dayHours) {
        res.hours[rr] += dayHours[rr];
        res.utilDays[rr].push(dayHours[rr] / capacity(rr));
      }
      util = est;
      res.daily.push({ day: d + 1, release: release, tasks: n, qaUtil: dayHours.qa / capacity('qa'), tlUtil: dayHours.tl / capacity('tl'), poUtil: dayHours.po / capacity('po') });
    }
    return summarize(res, P, S, modes);
  }

  function simTask(rng, P, S, modes, mix, sampleBase, util, release, dayHours, kbStale, trace) {
    var T = { incident: 0, escReq: 0, escCode: 0, routine: 0, rework: 0, calls: 0, TP: 0, FN: 0, FP: 0, TN: 0, agentDefects: 0, kbMiss: false };
    var latent = { req: 0, code: 0 }, testWeak = false, falseGreen = false;
    var finish = {};
    var adaptiveOn = S.adaptive && release;
    var sample = adaptiveOn ? Math.max(sampleBase, .5) : sampleBase;
    var flagD = adaptiveOn ? .75 : P.hitlFlagDefect, flagF = adaptiveOn ? .25 : P.hitlFlagFalse;
    var extra = P.reviewExtraMin / 60 / 5; // доп. минуты на задачу, распределены по ~5 проверкам

    function addH(role, h, opF) { dayHours[role] += h; if (opF >= .8) T.routine += h; }
    function wait(role) {
      var u = clamp(util[role], 0, .92);
      return rng.exp(ROLES[role].wait / (1 - u) * (1 - .3)); // при загрузке 30% — базовое ожидание
    }
    function fatigue(role) {
      var pen = P.fatiguePenalty * (S.adaptive ? .5 : 1);
      return 1 - pen * clamp((util[role] - .7) / .3, 0, 1);
    }
    function reviewer(role) {
      var prof = PROFILES[rng.pick(mix)];
      var sens = prof.sens, spec = prof.spec;
      if (S.training) { sens = Math.min(.95, sens + .08); spec = Math.min(.97, spec + .04); }
      sens = clamp(sens + (P.sensShift || 0), .05, .98);
      return { sens: sens * fatigue(role), spec: spec };
    }
    // человек решает по результату агента; возвращает true, если дефект пойман
    function judge(role, defect) {
      var rv = reviewer(role);
      if (defect) { if (rng() < rv.sens) { T.TP++; return true; } T.FN++; return false; }
      if (rng() < rv.spec) { T.TN++; } else { T.FP++; return 'fp'; }
      return false;
    }
    function addDefect(op) {
      if (op.kind === 'req') latent.req++;
      else if (op.kind === 'code') latent.code++;
      else if (op.kind === 'test') testWeak = true;
      else if (op.kind === 'gate_test') falseGreen = true;
      else if (op.kind === 'kb') T.kbMiss = true;
    }
    function lateFix(type) { // возврат на доработку после обнаружения ниже по течению
      var dur = 0, h;
      if (type === 'req') {
        h = .10; addH('analyst', h, 0); T.rework += h; dur += wait('analyst') + h;
        h = .05; addH('po', h, 0); T.rework += h; dur += wait('po') + h;
      } else {
        if (S.key === 'S0') { h = .25; addH('dev', h, 0); T.rework += h; dur += wait('dev') + h; }
        else { T.calls++; h = .10; addH('dev', h, 0); T.rework += h; dur += .10 + wait('dev') + h; }
        h = .03; addH('qa', h, 0); T.rework += h; dur += .20 + h; // повторный прогон тестов
      }
      return dur;
    }

    for (var i = 0; i < OPS.length; i++) {
      var op = OPS[i], mode = modes[op.id];
      var start = 0;
      for (var q = 0; q < op.deps.length; q++) start = Math.max(start, finish[op.deps[q]]);
      var dur = 0, defect = false, h, ev = { id: op.id, name: op.name, mode: mode, notes: [] };
      var role = op.role;
      if (adaptiveOn && op.id === 6) { role = 'dev'; ev.notes.push('пик релиза: разбор доступа передан допущенному senior-разработчику'); }
      ev.role = role;

      if (mode === 'MAN' || mode === 'HAM') {
        h = rng.logn(op.h, .35) * (mode === 'HAM' ? .8 : 1) + extra * 0;
        if (mode === 'HAM') T.calls++;
        addH(role, h, op.F);
        dur = wait(role) + h;
        var ph = pHuman(op) * (mode === 'HAM' ? .9 : 1);
        if (op.id === 2 && S.kb) ph *= (.6 + kbStale);
        defect = rng() < ph;
        ev.notes.push(mode === 'HAM' ? 'человек выполняет, ИИ подсказывает' : 'выполняет человек');
        if (defect) ev.notes.push('человек допустил ошибку');
      } else {
        T.calls++;
        dur = agentTime(op);
        var pa = pAgent(op, P);
        if (op.id === 2 && S.kb) pa *= (.6 + kbStale);
        defect = rng() < pa;
        if (defect) T.agentDefects++;
        ev.notes.push('агент подготовил результат' + (defect ? ' — с ошибкой' : ''));
        addH(role, S.overhead, 0); // мониторинг потока агента
        var reviewH = .5 * op.h + extra;
        var caught = false, fp = false;
        if (mode === 'HOOTL') {
          // без человека
        } else if (mode === 'HOTL') {
          if (rng() < sample) { // выборочная проверка, не блокирует поток
            addH(role, reviewH, op.F); ev.notes.push('попал в выборку: человек проверяет параллельно');
            var jr = judge(role, defect);
            if (jr === true) { caught = true; } else if (jr === 'fp') fp = true;
          }
        } else if (mode === 'HITL') {
          var flagged = defect ? rng() < flagD : rng() < flagF;
          if (flagged) {
            addH(role, reviewH, op.F); ev.notes.push('агент сомневается и эскалирует человеку');
            dur += wait(role) + reviewH;
            var j2 = judge(role, defect);
            if (j2 === true) caught = true; else if (j2 === 'fp') fp = true;
          }
        } else if (mode === 'HIC') {
          addH(role, reviewH, op.F); ev.notes.push('обязательное решение человека');
          dur += wait(role) + reviewH;
          var j3 = judge(role, defect);
          if (j3 === true) caught = true; else if (j3 === 'fp') fp = true;
          if (!defect && rng() < pHuman(op) * .5) { defect = true; ev.notes.push('ошибка в решении человека'); } // ошибка собственного решения человека
        }
        if (caught) {
          ev.notes.push('человек нашёл ошибку агента, исправлено');
          h = .25 * op.h; addH(role, h, 0); T.rework += h; T.calls++;
          dur += agentTime(op) + h + (mode === 'HOTL' ? 0 : 0);
          if (rng() >= P.fixFail) defect = false;
        }
        if (fp) { ev.notes.push('человек отклонил верный результат — лишняя переделка'); // часто вручную
          h = .5 * op.h; addH(role, h, 0); T.rework += h;
          if (mode !== 'HOTL') dur += h;
        }
      }
      if (op.machine) dur += op.machine;
      if (defect) addDefect(op);

      // ---- обнаружение скрытых дефектов выше по течению ----
      if (op.kind === 'gate_test') {
        if (!falseGreen && latent.code > 0) {
          var cov = testWeak ? .45 : .75, found = 0;
          for (var c = 0; c < latent.code; c++) if (rng() < cov) found++;
          if (found > 0) {
            latent.code -= found; ev.notes.push('тесты нашли ошибку кода: QA разбирает сбой, патч на доработку');
            // сбой разбирает QA (во всех режимах), затем исправление
            h = .15; addH('qa', h, 0); T.rework += h; dur += wait('qa') + h;
            dur += lateFix('code');
          }
        }
      } else if (op.inspect) {
        var humanLooks = (mode === 'MAN' || mode === 'HAM' || mode === 'HIC' || mode === 'HITL');
        var sens;
        if (mode === 'MAN' || mode === 'HAM') sens = PEER_SENS * fatigue(role);
        else if (mode === 'HIC' || mode === 'HITL') sens = reviewer(role).sens;
        else sens = .5 * (rng() < sample ? 1.6 : 1) * .6; // ИИ-ревьюер (HOTL/HOOTL) + редкая выборка
        if (mode === 'HITL') sens *= .5; // человек смотрит только эскалации
        for (var typ in op.inspect) {
          var cnt = latent[typ], fnd = 0;
          for (var c2 = 0; c2 < cnt; c2++) if (rng() < op.inspect[typ] * sens) fnd++;
          if (fnd > 0) { latent[typ] -= fnd; dur += lateFix(typ); ev.notes.push('найдена ' + (typ === 'req' ? 'ошибка требований' : 'ошибка кода') + ' с предыдущих шагов — возврат'); }
        }
      }
      finish[op.id] = start + dur; ev.start = start; ev.end = start + dur; ev.defect = defect;
      if (falseGreen && op.kind === 'gate_test') ev.notes.push('ложный «зелёный»: отчёт показал успех');
      if (trace) trace.push(ev);
    }
    T.escReq = latent.req; T.escCode = latent.code;
    var inc = latent.req + latent.code; // разбор инцидента в production (тушение пожаров)
    if (inc > 0) { addH('dev', 1.0 * inc, 0); addH('qa', .3 * inc, 0); addH('tl', .2 * inc, 0); T.incident = 1.5 * inc; }
    T.lead = finish[10];
    if (trace) trace.result = { escReq: latent.req, escCode: latent.code, lead: T.lead };
    return T;
  }

  function quantile(a, q) { var s = a.slice().sort(function (x, y) { return x - y; }); var p = (s.length - 1) * q, b = Math.floor(p); return s[b] + (s[Math.min(b + 1, s.length - 1)] - s[b]) * (p - b); }
  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }

  function aiShare(modes) {
    var tot = 0, w = 0;
    for (var i = 0; i < OPS.length; i++) {
      var m = modes[OPS[i].id]; tot += OPS[i].h;
      if (m === 'HOTL' || m === 'HITL' || m === 'HOOTL') w += OPS[i].h;
      else if (m === 'HAM' || m === 'HIC') w += .5 * OPS[i].h;
    }
    return w / tot;
  }

  function summarize(res, P, S, modes) {
    var n = res.tasks || 1, months = P.days / 21;
    var totalH = 0, r; for (r in res.hours) totalH += res.hours[r];
    var util = {}, utilPeak = {};
    for (r in res.utilDays) { util[r] = mean(res.utilDays[r]); utilPeak[r] = quantile(res.utilDays[r], .95); }
    var labor = totalH / n;
    var cost = labor * P.rate + res.agentCalls / n * P.callCost + (S.harness ? P.harnessPerTask : 0);
    var overrides = res.TP + res.FP;
    return {
      scenario: S.key, title: S.title,
      tasks: res.tasks,
      leadMedian: quantile(res.lead, .5), leadP85: quantile(res.lead, .85), leadMean: mean(res.lead),
      prodErrorsMonth: res.escaped / months,
      escapedReqMonth: res.escapedReq / months, escapedCodeMonth: res.escapedCode / months,
      laborPerTask: labor, reworkPerTask: res.reworkHours / n, incidentPerTask: res.incidentHours / n, routineShare: res.routineHours / totalH,
      costPerTask: cost,
      // Override Accuracy (кейс): доля случаев «ИИ не справился», когда человек верно вмешался
      overrideAccuracy: (res.TP + res.FN) ? res.TP / (res.TP + res.FN) : null,
      overridePrecision: overrides ? res.TP / overrides : null, // доля обоснованных отклонений среди всех отклонений
      reviews: res.TP + res.FN + res.FP + res.TN,
      aiShare: aiShare(modes),
      util: util, utilPeak: utilPeak,
      daily: res.daily, leads: res.lead,
      clarity: S.clarity, identity: S.identity
    };
  }

  // Прокси удовлетворённости (0–10). База 6,5 (кейс) у сценария S0. Веса — допущения, отчёт показывает диапазон.
  function satisfaction(m, base, w) {
    w = w || { load: 2.0, rework: 0.8, routine: 0.6, role: 0.6 };
    function avgUtil(x) { return (x.util.qa + x.util.tl + x.util.po + x.util.dev + x.util.analyst) / 5; }
    function peakUtil(x) { return Math.max(x.utilPeak.qa, x.utilPeak.tl, x.utilPeak.po); }
    var load = .5 * (avgUtil(m) / avgUtil(base) - 1) + .5 * (peakUtil(m) / peakUtil(base) - 1);
    var rework = clamp((m.reworkPerTask + m.incidentPerTask) / (base.reworkPerTask + base.incidentPerTask) - 1, -1, 2);
    var routineRelief = (base.routineShare - m.routineShare) / base.routineShare;
    var s = 6.5 - w.load * load - w.rework * rework * .5 + w.routine * routineRelief + w.role * (m.clarity + m.identity);
    return clamp(s, 0, 10);
  }
  function tlx(m) { // прокси субъективной нагрузки QA по шкале NASA-TLX 0–100
    return clamp(25 + 55 * m.util.qa + 20 * Math.max(0, m.utilPeak.qa - .8) / .2, 0, 100);
  }

  // Монте-Карло: несколько прогонов и сводка
  function runMany(scenKey, params, reps) {
    var out = [];
    for (var i = 0; i < reps; i++) {
      var p = {}; for (var k in (params || {})) p[k] = params[k];
      p.seed = (params && params.seed ? params.seed : 1) * 1000 + i;
      out.push(simulate(scenKey, p));
    }
    return out;
  }

  // Одна заявка с журналом событий (для демо)
  function traceOne(scenKey, params, seed, util, release) {
    var S0_ = SCENARIOS[scenKey], S = {}, k; for (k in S0_) S[k] = S0_[k];
    var P = {}; for (k in DEFAULTS) P[k] = DEFAULTS[k]; for (k in (params || {})) if (params[k] !== undefined) P[k] = params[k];
    if (params && params.adaptive !== undefined) S.adaptive = params.adaptive;
    if (params && params.training !== undefined) S.training = params.training;
    var modes = P.modesOverride || S.modes, mix = P.mixOverride || S.mix;
    var sample = P.sampleOverride != null ? P.sampleOverride : S.sample;
    var tr = []; var u = util || { analyst: .4, po: .45, dev: .3, tl: .5, qa: .3 };
    simTask(makeRng(seed || 1), P, S, modes, mix, sample, u, !!release, { analyst: 0, po: 0, dev: 0, tl: 0, qa: 0 }, .2, tr);
    return tr;
  }
  var API = { traceOne: traceOne, OPS: OPS, ROLES: ROLES, PROFILES: PROFILES, SCENARIOS: SCENARIOS, DEFAULTS: DEFAULTS, MODES: MODES,
    simulate: simulate, runMany: runMany, satisfaction: satisfaction, tlx: tlx, quantile: quantile, mean: mean,
    pHuman: pHuman, pAgent: pAgent, capacity: capacity, aiShare: aiShare };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.CalibrSim = API;
})(this);
