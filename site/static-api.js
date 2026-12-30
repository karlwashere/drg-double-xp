// "static" mode (GitHub Pages): replays in JavaScript the routes of api/api.py from the files
// that tools/build_static.py generates at every data update:
//   data/index.json             months available, filter values, archive bounds;
//   data/missions-YYYY-MM.json  the missions of one month, in a compact form (see month_file there).
// Months are loaded on demand: the upcoming missions only need one or two, the history needs all the past ones.
// The pages see no difference: common.js calls readStatic() instead of fetch('api/...').
(function () {
  const PER_PAGE = 50;
  const MATCHES_PER_PAGE = 200;
  const DAY_MS = 86400 * 1000;
  const SEASON_DAYS = 14; // see recentSeason()
  const SLOT_MS = 30 * 60 * 1000; // a mission stays available for 30 min
  const VALIDITY_MS = 5 * 60 * 1000; // the index is not downloaded again more than once every 5 min
  const NO_MUTATOR = 'none';
  const NO_WARNING = 'none';
  // Row layout of a month file.
  const START = 0, BIOME = 1, MISSION = 2, SECONDARY = 3, LENGTH = 4, COMPLEXITY = 5,
    WARNINGS = 6, MUTATOR = 7, NAME = 8, SEASONS = 9;

  let index = null;
  let indexLoadedAt = 0;
  let months = new Map(); // "YYYY-MM" -> promise of a decoded month

  async function getJson(path) {
    const response = await fetch(path, { cache: 'no-cache' });
    if (!response.ok) throw new Error(response.status);
    return response.json();
  }

  async function loadIndex() {
    if (index && Date.now() - indexLoadedAt < VALIDITY_MS) return index;
    const fresh = await getJson('data/index.json');
    if (!index || fresh.generated_at !== index.generated_at) months = new Map(); // new data: reload months
    index = fresh;
    indexLoadedAt = Date.now();
    return index;
  }

  function loadMonth(month) {
    if (!months.has(month)) {
      const promise = getJson(`data/missions-${month}.json`).then((file) => {
        const [year, number] = month.split('-').map(Number);
        return { ...file, base: Date.UTC(year, number - 1, 1) };
      });
      promise.catch(() => months.delete(month)); // a failed load can be retried
      months.set(month, promise);
    }
    return months.get(month);
  }

  // Months of the index that overlap [fromMs, toMs].
  async function monthsBetween(fromMs, toMs) {
    const { months: list } = await loadIndex();
    const first = iso(new Date(fromMs)).slice(0, 7);
    const last = iso(new Date(toMs)).slice(0, 7);
    return Promise.all(list.map((m) => m.month).filter((m) => m >= first && m <= last).map(loadMonth));
  }

  function iso(date) {
    return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  // Like int() on the Python side: refuses anything that is not an integer.
  function integer(value, fallback) {
    if (value === undefined) return fallback;
    if (!/^[+-]?\d+$/.test(value)) throw new Error('invalid parameter');
    return parseInt(value, 10);
  }

  // Milliseconds of a UTC day (YYYY-MM-DD) or time (YYYY-MM-DDTHH:MM:SSZ), written exactly like that.
  function instant(value, format) {
    const ms = format.test(value) ? Date.parse(value) : NaN;
    if (Number.isNaN(ms) || !iso(new Date(ms)).startsWith(value)) throw new Error('invalid parameter');
    return ms;
  }

  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  // Comma-separated list of accepted values, or null for everything.
  function choice(value) {
    const values = (value || '').split(',').filter(Boolean);
    return values.length ? values : null;
  }

  // Filters of a request, translated into a test on the compact rows of one month.
  function matcher(params, month) {
    const d = month.dictionaries;
    const indexes = (key, values) => (values ? new Set(values.map((v) => d[key].indexOf(v))) : null);
    const missionTypes = indexes('mission', choice(params.mission));
    const biomes = indexes('biome', choice(params.biome));
    // In the rows, -1 means "no mutator": an unknown mutator name must not be turned into it.
    const mutatorValues = choice(params.mutator);
    const mutators = mutatorValues && new Set();
    for (const v of mutatorValues || []) {
      const k = v === NO_MUTATOR ? -1 : d.mutator.indexOf(v);
      if (v === NO_MUTATOR || k !== -1) mutators.add(k);
    }
    // A mission matches the warning filter when it has at least one of the selected warnings, or all
    // of them with warning_mode=all. An unknown warning never matches (like instr() in api.py).
    const warningValues = choice(params.warning);
    const noWarning = !!warningValues && warningValues.includes(NO_WARNING);
    const named = (warningValues || []).filter((v) => v !== NO_WARNING).map((v) => d.warning.indexOf(v));
    const allWarnings = params.warning_mode === 'all';
    const warningTest = (r) => {
      const tests = named.map((k) => k !== -1 && r[WARNINGS].includes(k));
      if (noWarning) tests.push(r[WARNINGS].length === 0);
      return allWarnings ? tests.every(Boolean) : tests.some(Boolean);
    };
    const length = params.length ? integer(params.length) : null;
    const season = params.season ? d.season.indexOf(params.season) : null;
    return (r) => (!missionTypes || missionTypes.has(r[MISSION]))
      && (!biomes || biomes.has(r[BIOME]))
      && (!mutators || mutators.has(r[MUTATOR]))
      && (!warningValues || warningTest(r))
      && (length === null || r[LENGTH] === length)
      && (season === null || r[SEASONS].includes(season));
  }

  function startMs(month, r) {
    return month.base + r[START] * 60000;
  }

  // Full mission object, with the same fields as the API.
  function decode(month, r) {
    const d = month.dictionaries;
    return {
      start: iso(new Date(startMs(month, r))),
      biome: d.biome[r[BIOME]],
      mission: d.mission[r[MISSION]],
      secondary: d.secondary[r[SECONDARY]],
      length: r[LENGTH],
      complexity: r[COMPLEXITY],
      warnings: r[WARNINGS].map((w) => d.warning[w]),
      mutator: r[MUTATOR] === -1 ? null : d.mutator[r[MUTATOR]],
      name: d.name[r[NAME]],
      seasons: r[SEASONS].map((s) => d.season[s]),
    };
  }

  async function upcoming(params) {
    const hours = Math.min(integer(params.hours, 24), 24 * 14);
    const now = Date.now();
    let after = now - SLOT_MS;
    let until = now + hours * 3600 * 1000;
    let firstDay = Math.floor(now / DAY_MS) * DAY_MS;
    if (params.day) {
      const day = instant(params.day, /^\d{4}-\d{2}-\d{2}$/);
      if (day < firstDay) throw new Error('invalid parameter');
      firstDay = day;
      after = Math.max(after, day - 1);
      until = day + DAY_MS - 1;
    }
    const missions = [];
    const knownDays = new Set();
    for (const month of await monthsBetween(Math.min(after, firstDay), until)) {
      const ok = matcher(params, month);
      for (const r of month.rows) {
        const t = startMs(month, r);
        knownDays.add(Math.floor(t / DAY_MS) * DAY_MS);
        if (t > after && t <= until && ok(r)) missions.push(decode(month, r));
      }
    }
    const { known_until: knownUntil } = await loadIndex();
    const missingDays = [];
    for (let day = firstDay; day <= Math.min(until, Date.parse(knownUntil)); day += DAY_MS) {
      if (!knownDays.has(day)) missingDays.push(iso(new Date(day)).slice(0, 10));
    }
    // The rows are already in the API's order: start, biome, source order.
    return { missions, known_until: knownUntil, missing_days: missingDays };
  }

  // Every match from now to the end of the forecast, by pages that never split a 30-minute slot.
  async function matches(params) {
    const cursor = params.after ? instant(params.after, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/) : null;
    const after = Math.max(Date.now() - SLOT_MS, cursor === null ? -Infinity : cursor);
    const { months: list } = await loadIndex();
    const first = iso(new Date(after)).slice(0, 7);
    if (cursor === null) list.filter((m) => m.month >= first).forEach((m) => loadMonth(m.month).catch(() => {}));
    const missions = [];
    let total = 0;
    let last = null; // start of the page's last mission
    let more = false;
    for (const { month: name } of list) {
      if (name < first) continue;
      const month = await loadMonth(name);
      const ok = matcher(params, month);
      for (const r of month.rows) {
        const t = startMs(month, r);
        if (t <= after || !ok(r)) continue;
        total += 1;
        if (missions.length >= MATCHES_PER_PAGE && t !== last) more = true;
        if (more) {
          if (cursor !== null) break; // the total is only counted for the first page
          continue;
        }
        missions.push(decode(month, r));
        last = t;
      }
      if (more && cursor !== null) break;
    }
    return { total: cursor === null ? total : null, missions, after: more ? iso(new Date(last)) : null };
  }

  // Like recent_season() in api.py: the most recent season of the missions known up to a given time,
  // over the two days before now, or before the last of these missions when it is older.
  async function recentSeason(until, archiveSince) {
    const loaded = await monthsBetween(Math.min(until, Date.now()) - 2 * DAY_MS, until);
    const rowsOf = (list) => list.flatMap((month) => month.rows
      .filter((r) => startMs(month, r) <= until).map((r) => ({ month, r, t: startMs(month, r) })));
    let rows = rowsOf(loaded);
    if (!rows.length) rows = rowsOf(await monthsBetween(Date.parse(archiveSince), until));
    const last = rows.reduce((max, { t }) => Math.max(max, t), -Infinity);
    const since = Math.min(Date.now(), last) - 2 * DAY_MS;
    let best = -1;
    for (const { month, r, t } of rows) {
      if (t < since) continue;
      for (const s of r[SEASONS]) {
        const name = month.dictionaries.season[s];
        if (/^s\d+$/.test(name)) best = Math.max(best, Number(name.slice(1)));
      }
    }
    return best >= 0 ? `s${best}` : null;
  }

  async function filters(params) {
    const i = await loadIndex();
    const forced = (window.DRG_CONFIG || {}).currentSeason;
    const now = Date.now();
    const current = forced || await recentSeason(now + SEASON_DAYS * DAY_MS, i.archive_since) || 's0';
    return {
      missions: i.missions,
      biomes: i.biomes,
      mutators: i.mutators,
      warnings: i.warnings,
      seasons: i.seasons,
      current_season: current,
      // Only the history needs it: the other page does not have to load the past months.
      archive_season: params.archive
        ? forced || await recentSeason(now - SEASON_DAYS * DAY_MS, i.archive_since) || current : undefined,
      archive_since: i.archive_since,
      known_until: i.known_until,
    };
  }

  async function search(params) {
    const now = Date.now();
    const period = params.period || 'past';
    const page = Math.max(1, integer(params.page, 1));
    const { archive_since: first, known_until: last } = await loadIndex();
    // Only the months of the period: the forecast can be much larger than the archive.
    const loaded = await monthsBetween(
      period === 'upcoming' ? now : Date.parse(first), period === 'past' ? now : Date.parse(last));

    // The matching rows; their rank (n) in the overall order breaks ties like the database's id does.
    const found = [];
    let n = 0;
    for (const month of loaded) {
      const ok = matcher(params, month);
      for (const r of month.rows) {
        const t = startMs(month, r);
        const inPeriod = period === 'past' ? t <= now : period === 'upcoming' ? t > now : true;
        if (inPeriod && ok(r)) found.push({ month, r, t, biome: month.dictionaries.biome[r[BIOME]], n });
        n += 1;
      }
    }
    // ORDER BY start (DESC or ASC), biome, id (DESC or ASC), like api.py.
    const descending = period !== 'upcoming';
    found.sort((a, b) => {
      if (a.t !== b.t) return descending ? b.t - a.t : a.t - b.t;
      if (a.biome !== b.biome) return compare(a.biome, b.biome);
      return descending ? b.n - a.n : a.n - b.n;
    });

    return {
      total: found.length,
      page,
      per_page: PER_PAGE,
      missions: found.slice((page - 1) * PER_PAGE, page * PER_PAGE).map((f) => decode(f.month, f.r)),
    };
  }

  const ROUTES = { '/api/upcoming': upcoming, '/api/matches': matches, '/api/filters': filters, '/api/missions': search };

  window.readStatic = async function (path) {
    const url = new URL(path, 'http://local/');
    const route = ROUTES[url.pathname];
    if (!route) throw new Error('404');
    return route(Object.fromEntries(url.searchParams));
  };
})();
