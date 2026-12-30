// Home page: the next mission matching the filters (Double XP by default) + the live and upcoming
// ones, loaded 24 hours at a time ("Load one more day") and shown 100 at a time ("Show more missions").
// The date picker shows one UTC day instead, and "Find all missions" lists every match of the forecast.
const form = document.getElementById('filters');
// The default season is the current one, known once api/filters has been loaded.
let defaultFilters = { mission: '', biome: '', mutator: DEFAULT_MUTATOR, warning: '', warning_mode: '', length: '', season: '' };
const nextDayButton = document.getElementById('next-day');
const moreButton = document.getElementById('more-missions');
const MAX_DAYS = 14; // limit of the API (api/upcoming)
const SHOWN_STEP = 100; // missions added to the list by "Show more missions"
let days = 1; // number of 24-hour periods loaded
let shown = SHOWN_STEP; // number of missions shown in the list
let knownUntil = null; // start of the last known mission (api/filters)

const DAY_MS = 86400000;
const nextSection = document.getElementById('next');
const upcomingTitle = document.getElementById('upcoming-title');
const upcomingList = document.getElementById('upcoming');
const dateControl = document.getElementById('forecast-control');
const dateInput = document.getElementById('forecast-day');
const dateLabel = document.getElementById('forecast-label');
const dateStatus = document.getElementById('forecast-status');
const liveButton = document.getElementById('forecast-live');
const calendarButton = document.getElementById('forecast-open');
const previousDateButton = document.getElementById('forecast-prev');
const nextDateButton = document.getElementById('forecast-next');
const findButton = document.getElementById('find-missions');
const utcDayFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
let finding = null; // state of "Find all missions", null in the other views

function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function syncDate(missingDays = []) {
  dateInput.min = utcDay(Date.now());
  dateInput.max = knownUntil ? knownUntil.slice(0, 10) : '';
  if (dateInput.value && dateInput.value < dateInput.min) dateInput.value = '';
  const day = dateInput.value;
  const ended = !dateInput.max || dateInput.max < dateInput.min;
  dateInput.disabled = calendarButton.disabled = ended;
  previousDateButton.disabled = !day;
  nextDateButton.disabled = ended || (day || dateInput.min) >= dateInput.max;
  liveButton.hidden = !day;
  dateControl.classList.toggle('selected', !!day);
  dateLabel.textContent = day ? utcDayFmt.format(new Date(day)) : finding ? 'All dates' : 'Live';
  if (!knownUntil) return;
  dateStatus.textContent = `Forecast ${ended ? 'ended' : 'through'} ${utcDayFmt.format(new Date(knownUntil))} · UTC`
    + (missingDays.length ? ` · Missing dates: ${missingDays.join(', ')}` : '');
}

// Shows one UTC day, or the live view when the day is empty.
function selectDay(day) {
  if (day && (day < dateInput.min || day > dateInput.max)) {
    dateInput.reportValidity();
    return;
  }
  stopFinding();
  dateInput.value = day;
  days = 1;
  loaded = false;
  syncDate();
  reload();
}

function openCalendar() {
  try { dateInput.showPicker(); } catch (e) { dateInput.focus(); }
}

function countdown(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `in ${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `in ${h} h ${String(m).padStart(2, '0')}` : `in ${h} h`;
}

function currentFilters() {
  return Object.fromEntries(new FormData(form));
}

function hasActiveFilter(filters) {
  return Object.values(filters).some(Boolean);
}

function showFeatured(m, now, filtered) {
  const zone = document.getElementById('featured');
  const kind = missionKind(currentFilters());
  if (!m) {
    zone.innerHTML = filtered
      ? `<p class="empty">No matching ${kind} ${inPeriod()}.</p>`
      : `<p class="empty">No known ${kind} for now.</p>`;
    return;
  }
  const start = new Date(m.start);
  const live = start <= now;
  const end = new Date(start.getTime() + SLOT_MS);
  zone.style.setProperty('--biome', BIOME_COLORS[m.biome] || '');
  zone.innerHTML = `
    <p class="countdown">${live ? 'Live now' : dateInput.value ? `${m.start.slice(11, 16)} UTC` : countdown(start - now)}</p>
    <p class="when">${live
      ? `Available until ${timeFmt.format(end)}`
      : `${dayLabel(start)} at ${timeFmt.format(start)}`}</p>
    ${missionContent(m)}`;
}

let missions = [];
let loaded = false;
let pendingRequest = 0;

function periodLabel() {
  if (dateInput.value) return `${utcDayFmt.format(new Date(dateInput.value))} (UTC)`;
  return days === 1 ? 'next 24 hours' : `next ${days} days`;
}

function inPeriod() {
  return `${dateInput.value ? 'on' : 'in the'} ${periodLabel()}`;
}

// No more day to load once the API limit or the end of the known forecast is reached.
function canLoadMore() {
  if (dateInput.value || days >= MAX_DAYS) return false;
  return !knownUntil || Date.now() + days * 86400000 < new Date(knownUntil).getTime();
}

function refresh() {
  if (finding) {
    // A slot has ended: start again from the live missions, unless the list is being read.
    if (finding.slot !== Math.floor(Date.now() / SLOT_MS) && window.scrollY < upcomingList.offsetTop) findMissions();
    return;
  }
  if (!loaded) return;
  const now = new Date();
  const filters = currentFilters();
  const filtered = hasActiveFilter(filters);
  // The API already applied the filters; keep the missions that have not ended yet.
  const active = missions.filter((m) => new Date(m.start).getTime() + SLOT_MS > now);
  document.getElementById('next-title').textContent = `Next ${missionKind(filters)}`;
  showFeatured(active[0], now, filtered);
  const period = periodLabel();
  upcomingTitle.textContent = period[0].toUpperCase() + period.slice(1);
  // The list also contains the featured mission: it is the complete timeline.
  upcomingList.innerHTML = active.length
    ? groupByDay(active.slice(0, shown), now)
    : `<p class="empty">${filtered
      ? `No missions match these filters ${inPeriod()}.`
      : `Nothing scheduled ${inPeriod()}.`}</p>`;
  const hidden = active.length - shown;
  moreButton.hidden = hidden <= 0;
  moreButton.textContent = `Show more missions (${hidden.toLocaleString('en-GB')} left)`;
  // A further day only makes sense once everything already loaded is on screen.
  nextDayButton.hidden = hidden > 0 || !canLoadMore();
}

async function load() {
  const request = ++pendingRequest;
  nextDayButton.disabled = true;
  syncDate();
  const params = new URLSearchParams({ hours: days * 24, ...currentFilters() });
  if (dateInput.value) params.set('day', dateInput.value);
  try {
    const response = await readApi(`api/upcoming?${params}`);
    if (request !== pendingRequest) return true; // a more recent load was started
    missions = response.missions;
    knownUntil = response.known_until || knownUntil;
    syncDate(response.missing_days);
  } catch (e) {
    if (!loaded && request === pendingRequest) {
      upcomingList.replaceChildren();
      moreButton.hidden = nextDayButton.hidden = true;
      document.getElementById('featured').innerHTML =
        '<p class="empty">Couldn\'t load missions. Please try again in a moment.</p>';
    }
    return false;
  } finally {
    nextDayButton.disabled = false;
  }
  loaded = true;
  refresh();
  return true;
}

// New filters: back to the first missions of the period already loaded.
function reload() {
  if (finding) {
    findMissions();
    return;
  }
  shown = SHOWN_STEP;
  load();
}

// "Find all missions": every match from now to the end of the forecast, loaded page by page
// (api/matches) when the end of the list gets close to the screen.
const listEnd = new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting) && finding) appendMatches(finding);
}, { rootMargin: '800px' });

function findMissions() {
  pendingRequest += 1; // drops the answer of a load in progress
  listEnd.disconnect();
  finding = { params: new URLSearchParams(currentFilters()), slot: Math.floor(Date.now() / SLOT_MS), count: 0, after: null, busy: false };
  dateInput.value = '';
  days = 1;
  loaded = false;
  syncDate();
  nextSection.hidden = true;
  moreButton.hidden = nextDayButton.hidden = true;
  upcomingTitle.textContent = 'Searching all dates…';
  upcomingList.replaceChildren();
  findButton.classList.add('searching');
  findButton.querySelector('span').textContent = 'Back to live';
  appendMatches(finding);
}

function stopFinding() {
  if (!finding) return;
  finding = null;
  listEnd.disconnect();
  nextSection.hidden = false;
  moreButton.hidden = true;
  upcomingTitle.textContent = 'Loading…';
  upcomingList.replaceChildren();
  findButton.classList.remove('searching');
  findButton.querySelector('span').textContent = 'Find all missions';
}

async function appendMatches(state) {
  if (state.busy) return;
  state.busy = true;
  listEnd.disconnect();
  moreButton.hidden = true;
  if (state.after) state.params.set('after', state.after);
  try {
    const page = await readApi(`api/matches?${state.params}`);
    if (state !== finding) return; // another search or view was started
    if (!state.after) {
      upcomingTitle.textContent = `${page.total.toLocaleString('en-GB')} matching mission${page.total === 1 ? '' : 's'}`;
    }
    const added = document.createElement('template');
    added.innerHTML = groupByDay(page.missions, new Date());
    // A day can be split between two pages: its missions join the list already shown.
    const heading = added.content.querySelector('.day');
    const lastHeading = [...upcomingList.querySelectorAll('.day')].pop();
    if (heading && lastHeading && heading.textContent === lastHeading.textContent) {
      const list = heading.nextElementSibling;
      lastHeading.nextElementSibling.append(...list.children);
      list.remove();
      heading.remove();
    }
    upcomingList.append(added.content);
    state.count += page.missions.length;
    state.after = page.after;
    if (!state.count) upcomingList.innerHTML = '<p class="empty">No matches in the forecast. Try fewer filters.</p>';
    if (state.after) {
      moreButton.textContent = 'Load more matches';
      moreButton.hidden = false;
      listEnd.observe(moreButton);
    }
  } catch (e) {
    if (state !== finding) return;
    if (!state.count) upcomingTitle.textContent = 'Search unavailable';
    moreButton.textContent = 'Retry search';
    moreButton.hidden = false;
  } finally {
    state.busy = false;
  }
}

async function start() {
  try {
    const f = await readApi('api/filters');
    fillFilters(form, f);
    defaultFilters = { ...defaultFilters, season: f.current_season };
    knownUntil = f.known_until;
    applyFilters(form, { ...defaultFilters, ...startFilters() });
    updateAddress(currentFilters(), defaultFilters);
  } catch (e) {
    form.hidden = true; // without the lists, the filters are useless
  }
  load();
}

form.addEventListener('change', (e) => {
  track(`filter-${filterName(e)}`);
  updateAddress(currentFilters(), defaultFilters);
  reload();
});
document.getElementById('reset').addEventListener('click', () => {
  track('filter-reset');
  applyFilters(form, defaultFilters);
  updateAddress(currentFilters(), defaultFilters);
  selectDay('');
});
moreButton.addEventListener('click', () => {
  if (finding) {
    appendMatches(finding);
    return;
  }
  track('show-more-missions');
  shown += SHOWN_STEP;
  refresh();
});
nextDayButton.addEventListener('click', async () => {
  track('load-one-more-day');
  days += 1;
  if (!(await load())) days -= 1; // failed: keep the period already shown
});

dateInput.addEventListener('change', (e) => {
  e.stopPropagation(); // not a filter: the form must not react
  if (!dateInput.validity.valid) return;
  track('select-date');
  selectDay(dateInput.value);
});
dateInput.addEventListener('blur', () => {
  if (!dateInput.validity.valid) selectDay('');
});
dateInput.addEventListener('click', (e) => {
  if (e.detail) openCalendar(); // a real click, not the keyboard
});
calendarButton.addEventListener('click', openCalendar);
previousDateButton.addEventListener('click', () => {
  selectDay(dateInput.value <= dateInput.min ? '' : utcDay(Date.parse(dateInput.value) - DAY_MS));
});
nextDateButton.addEventListener('click', () => {
  selectDay(utcDay(Date.parse(dateInput.value || dateInput.min) + DAY_MS));
});
liveButton.addEventListener('click', () => selectDay(''));
findButton.addEventListener('click', () => {
  if (finding) {
    selectDay('');
    return;
  }
  track('find-all-missions');
  findMissions();
});

start();
setInterval(refresh, 30 * 1000);
setInterval(() => { if (!finding) load(); }, 10 * 60 * 1000);
