import {
  HYFI_QUERY, archiveDays, centralDayBounds, fetchSensors, historicalSnapshot, parseArchive,
  readingTrend, request, sensorState, windowSeries,
} from './hyfi-data.mjs';

const toggle = document.getElementById('showHyfi');
const panel = document.getElementById('hyfiControls');
const health = document.getElementById('hyfiHealth');
const count = document.getElementById('hyfiCount');
const playback = document.getElementById('hyfiPlayback');
const timeSlider = document.getElementById('hyfiArchiveTime');
const clock = document.getElementById('hyfiArchiveClock');
const legend = document.getElementById('hyfiLegend');
const markers = L.layerGroup();
const byId = new Map();
const archives = new Map();
const archiveBase = location.hostname === 'mefferso.github.io'
  ? 'https://raw.githubusercontent.com/mefferso/Streetwise_NOLA/main/data/hyfi/'
  : './data/hyfi/';
const styles = {
  reading: {label: 'Recent reading', color: '#64d9dc'},
  stale: {label: 'Stale', color: '#ffba55', dash: '2 2'},
  offline: {label: 'Offline', color: '#b4a4de', dash: '4 2'},
  unavailable: {label: 'Unavailable', color: '#a3a9b0', hollow: true},
};

let busy = false;
let liveView = true;
let reachable = false;
let sensors = [];
let activePopup;
let lastSuccess;
let playbackDate;
let playbackBounds;
let playbackAt;
let playbackVersion = 0;
const localDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short',
});
const localHour = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

const playbackClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});

for (const style of Object.values(styles)) {
  const item = document.createElement('span');
  const dot = document.createElement('i');
  dot.style.setProperty('--hyfi-color', style.color);
  dot.className = style.dash ? 'hyfi-dashed' : style.hollow ? 'hyfi-hollow' : '';
  item.append(dot, style.label);
  legend.append(item);
}

function updateVisibility() {
  if (toggle.checked) markers.addTo(map);
  else map.removeLayer(markers);
  legend.hidden = !toggle.checked;
  panel.hidden = false;
  playback.hidden = liveView || !playbackBounds;
}

function cachedArchive(file, parse, missing) {
  const cached = archives.get(file);
  if (cached && Date.now() - cached.requested < 120_000) return cached.result;
  // Scheduled GITHUB_TOKEN pushes may not trigger a Pages rebuild.
  const result = request(archiveBase + file)
    .then(async response => parse(await response.text()))
    .catch(error => {
      if (error.status === 404 && missing) return [];
      if (archives.get(file)?.result === result) archives.delete(file);
      throw error;
    });
  if (archives.size >= 32) archives.delete(archives.keys().next().value);
  archives.set(file, {requested: Date.now(), result});
  return result;
}

function archiveFor(date) {
  return cachedArchive(date + '.jsonl', parseArchive, true);
}

function drawChart(canvas, points, from, to) {
  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  const values = points.map(point => point.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  ctx.clearRect(0, 0, width, height);
  ctx.strokeStyle = '#858e97';
  ctx.beginPath();
  ctx.moveTo(7, 8);
  ctx.lineTo(7, height - 8);
  ctx.lineTo(width - 7, height - 8);
  ctx.stroke();
  ctx.fillStyle = '#64d9dc';
  for (const point of points) {
    const x = 7 + (point.time - from) / (to - from) * (width - 14);
    const y = max === min ? height / 2 : 8 + (max - point.value) / (max - min) * (height - 16);
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fill();
  }
  return {min, max};
}

function describeStatus(sensor) {
  if (sensor.status === 'maintenancerequired') return 'Maintenance required';
  if (sensor.status === 'offlinetemporarily') return 'Offline temporarily';
  return sensor.rawStatus || 'Unknown';
}

function buildPopup(entry) {
  const root = document.createElement('div');
  root.className = 'hyfi-popup';
  root.innerHTML = `
    <div class="popup-title"></div>
    <div data-hyfi-reading></div>
    <div data-hyfi-age class="muted"></div>
    <div data-hyfi-trend></div>
    <label class="hyfi-period">History
      <select><option value="6">6 hours</option><option value="24">24 hours</option>
      <option value="48">48 hours</option><option value="72">72 hours</option></select>
    </label>
    <canvas width="580" height="185" role="img" hidden></canvas>
    <div class="hyfi-axis muted" hidden><span></span><span></span></div>
    <div data-hyfi-summary class="muted" aria-live="polite"></div>
  `;
  const age = root.querySelector('[data-hyfi-age]');
  const reading = root.querySelector('[data-hyfi-reading]');
  const trend = root.querySelector('[data-hyfi-trend]');
  const summary = root.querySelector('[data-hyfi-summary]');
  const title = root.querySelector('.popup-title');
  const select = root.querySelector('select');
  const canvas = root.querySelector('canvas');
  const axis = root.querySelector('.hyfi-axis');
  let drawVersion = 0;

  async function draw() {
    const version = ++drawVersion;
    const historical = !liveView;
    const now = historical ? playbackAt : Date.now();
    const hours = Number(select.value);
    const sensor = entry.sensor;
    const state = sensorState(sensor, now, historical || reachable);
    title.textContent = sensor.name;
    reading.textContent = `${describeStatus(sensor)} · ${styles[state].label}` +
      (sensor.value === null ? '' : ` · Raw ${sensor.value} (unit unknown)`);
    const minutes = sensor.time === null ? null : Math.floor((now - sensor.time) / 60_000);
    age.textContent = minutes === null ? 'Observation time unavailable' :
      `${localDate.format(sensor.time)} CT (inferred) · ${minutes < 0 ? 'ahead of browser clock' : minutes + ' min before ' + (historical ? 'playback' : 'now')}`;
    summary.textContent = 'Loading archived observations…';
    trend.textContent = '';
    canvas.hidden = true;
    axis.hidden = true;
    const results = await Promise.allSettled(archiveDays(now, hours).map(archiveFor));
    if (version !== drawVersion) return;
    const failed = results.some(result => result.status === 'rejected');
    const rows = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    const series = windowSeries(rows, sensor, now, hours, historical);
    const points = series.filter(obs => obs.status === 'installed' && obs.value !== null);
    if (!failed && (historical || reachable)) trend.textContent = readingTrend(series, sensor, now);
    if (!points.length) {
      summary.textContent = failed ? 'Could not load sensor history.' : 'No usable observations in this period.';
      return;
    }
    const from = now - hours * 3_600_000;
    const {min, max} = drawChart(canvas, points, from, now);
    canvas.setAttribute('aria-label', `Hydrograph of ${points.length} raw observations, ranging from ${min} to ${max}, units unknown`);
    canvas.hidden = false;
    axis.hidden = false;
    axis.firstElementChild.textContent = localHour.format(from);
    axis.lastElementChild.textContent = localHour.format(now) + ' CT';
    summary.textContent = `${points.length} raw reading${points.length === 1 ? '' : 's'} · ${min} to ${max} (units unknown)` +
      (failed ? ' · Archive partially unavailable' : '');
  }

  select.addEventListener('change', draw);
  activePopup = {entry, draw};
  draw();
  return root;
}

function render(observations, now, available) {
  const visibleIds = new Set();
  let recent = 0;
  for (const sensor of observations) {
    const status = sensorState(sensor, now, available);
    if (status === 'reading') recent++;
    if (!sensor.location) continue;
    visibleIds.add(sensor.id);
    let entry = byId.get(sensor.id);
    if (!entry) {
      const marker = L.circleMarker(sensor.location, {radius: 6, weight: 2});
      entry = {sensor, marker};
      marker.bindPopup(() => buildPopup(entry), {maxWidth: 330});
      marker.on('popupclose', () => {
        if (activePopup?.entry === entry) activePopup = null;
      });
      marker.addTo(markers);
      byId.set(sensor.id, entry);
    }
    entry.sensor = sensor;
    const style = styles[status];
    entry.marker.setLatLng(sensor.location).setStyle({
      color: style.color, fillColor: style.color, fill: !style.hollow,
      fillOpacity: 0.82, dashArray: style.dash ?? null,
    });
  }
  for (const [id, entry] of byId) {
    if (visibleIds.has(id)) continue;
    markers.removeLayer(entry.marker);
    byId.delete(id);
  }
  count.textContent = observations.length || '—';
  activePopup?.draw();
  return recent;
}

function renderLive() {
  const recent = render(sensors, Date.now(), reachable);
  health.textContent = reachable
    ? `City feed responding · ${recent} recent readings`
    : lastSuccess ? `City feed unavailable · last success ${localDate.format(lastSuccess)} CT` : 'City feed unavailable';
  health.classList.toggle('error-text', !reachable);
}

async function loadPlayback() {
  if (liveView || !playbackBounds) return;
  const version = ++playbackVersion;
  const minute = Number(timeSlider.value);
  playbackAt = minute === Number(timeSlider.max)
    ? playbackBounds.end - 1 : playbackBounds.start + minute * 60_000;
  const at = playbackAt;
  const date = playbackDate;
  timeSlider.setAttribute('aria-valuetext', playbackClock.format(at));
  clock.textContent = playbackClock.format(at);
  render([], at, true);
  health.classList.remove('error-text');
  health.textContent = 'Loading archived Hyfi observations…';
  try {
    const index = await cachedArchive('index.json', JSON.parse, false);
    const snapshot = await historicalSnapshot(index, date, at, archiveFor);
    if (version !== playbackVersion) return;
    render(snapshot.sensors, at, true);
    const observed = snapshot.sensors.length;
    const status = snapshot.hasCaptures
      ? observed ? `${observed} archived sites as of ${playbackClock.format(at)}` : 'No archived Hyfi observations available by this time.'
      : `No Hyfi observations were archived on ${date}.`;
    health.textContent = status +
      (!snapshot.hasCaptures && observed ? ` Showing ${observed} sites from earlier captures.` : '') +
      (snapshot.partial ? ' Archive partially unavailable.' : '');
    health.classList.toggle('error-text', snapshot.partial);
  } catch {
    if (version !== playbackVersion) return;
    health.textContent = 'Hyfi archive unavailable.';
    health.classList.add('error-text');
  }
}

function selectDate(date) {
  if (date !== playbackDate) {
    playbackDate = date;
    playbackBounds = centralDayBounds(date);
    if (playbackBounds) {
      const max = (playbackBounds.end - playbackBounds.start) / 60_000 - 1;
      timeSlider.max = max;
      timeSlider.value = Math.max(0, Math.min(max, Math.floor((Date.now() - playbackBounds.start) / 60_000)));
    }
  }
  updateVisibility();
  loadPlayback();
}

async function refreshHyfi() {
  if (!liveView || busy) return;
  busy = true;
  try {
    sensors = await fetchSensors();
    reachable = true;
    lastSuccess = Date.now();
  } catch {
    reachable = false;
  } finally {
    busy = false;
    if (liveView) renderLive();
  }
}

toggle.addEventListener('change', updateVisibility);
window.addEventListener('deja-view-mode', event => {
  liveView = event.detail.mode === 'live';
  playbackVersion++;
  render([], Date.now(), false);
  updateVisibility();
  if (liveView) {
    renderLive();
    refreshHyfi();
  }
});
window.addEventListener('deja-archive-date', event => selectDate(event.detail.date));
timeSlider.addEventListener('input', loadPlayback);
document.getElementById('refreshBtn').addEventListener('click', refreshHyfi);
setInterval(() => {
  if (document.getElementById('autoRefreshToggle').checked) refreshHyfi();
}, 120_000);

document.getElementById('hyfiSource').href = HYFI_QUERY.replace('/query', '');
updateVisibility();
refreshHyfi();
