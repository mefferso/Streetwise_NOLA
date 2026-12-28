const SERVICE_URL = 'https://eocgis.nola.gov:6443/arcgis/rest/services/Rainwater/Flooding/MapServer';
const AUTO_REFRESH_MS = 120_000;

const DEFAULT_LAYERS = [
  {
    id: 1,
    key: 'flooding',
    label: 'Flooded Streets',
    color: '#42a5ff',
    enabled: true,
  },
];

const state = {
  layers: structuredClone(DEFAULT_LAYERS),
  layerGroups: new Map(),
  reports: [],
  timer: null,
  mode: 'live',
  archiveDate: null,
  reportRequest: 0,
};

const map = L.map('map', {
  zoomControl: true,
  preferCanvas: true,
}).setView([29.9511, -90.0715], 12);

/* Historical markers are independent of both today's gauges and the 21F layer.
 * Never represent approximate landmark positions as precise dispatch geometry. */
const extraArchiveMarkers = L.featureGroup().addTo(map);

L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
  maxZoom: 20,
  attribution: '&copy; OpenStreetMap contributors &copy; CARTO',
}).addTo(map);

const els = {
  refreshBtn: document.getElementById('refreshBtn'),
  autoRefreshToggle: document.getElementById('autoRefreshToggle'),
  statusLine: document.getElementById('statusLine'),
  updatedLine: document.getElementById('updatedLine'),
  layerControls: document.getElementById('layerControls'),
  reportCount: document.getElementById('reportCount'),
  reportHeading: document.getElementById('reportHeading'),
  reportList: document.getElementById('reportList'),
  liveViewBtn: document.getElementById('liveViewBtn'),
  archiveViewBtn: document.getElementById('archiveViewBtn'),
  archiveControls: document.getElementById('archiveControls'),
  archiveDate: document.getElementById('archiveDate'),
  loadArchiveBtn: document.getElementById('loadArchiveBtn'),
  archiveStatus: document.getElementById('archiveStatus'),
};

els.refreshBtn.addEventListener('click', () => refreshAll({ fitBounds: false }));
els.autoRefreshToggle.addEventListener('change', configureAutoRefresh);
els.liveViewBtn.addEventListener('click', () => setViewMode('live'));
els.archiveViewBtn.addEventListener('click', () => setViewMode('archive'));
els.loadArchiveBtn.addEventListener('click', () => loadArchive(els.archiveDate.value, { fitBounds: true }));
els.archiveDate.addEventListener('change', () => loadArchive(els.archiveDate.value, { fitBounds: true }));

init();

async function init() {
  state.archiveDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  els.archiveDate.value = state.archiveDate;
  renderLayerControls();
  configureAutoRefresh();
  await refreshAll({ fitBounds: true });
}

async function refreshAll({ fitBounds = false } = {}) {
  if (state.mode === 'archive') {
    await loadArchive(els.archiveDate.value, { fitBounds });
    return;
  }
  const request = ++state.reportRequest;
  setStatus('Loading City 21F flood layer…');
  clearExtraArchiveMarkers();
  clearMap();

  try {
    const enabledLayers = state.layers.filter((layer) => layer.enabled);
    const responses = await Promise.allSettled(enabledLayers.map(queryLayer));
    if (request !== state.reportRequest) return;
    const reports = [];
    const errors = [];

    responses.forEach((response, index) => {
      const layer = enabledLayers[index];
      if (response.status === 'fulfilled') {
        layer.count = response.value.length;
        response.value.forEach(addReportToMap);
        reports.push(...response.value);
      }
      else errors.push(`${layer.label}: ${response.reason?.message || response.reason}`);
    });

    reports.sort((a, b) => (b.timeValue || 0) - (a.timeValue || 0));
    state.reports = reports;
    renderReports();
    renderLayerControls();
    if (fitBounds) fitToReports(reports);

    const activeText = `${reports.length} active flood report${reports.length === 1 ? '' : 's'}`;
    if (errors.length) {
      setStatus(`${activeText}; ${errors.length} layer error${errors.length === 1 ? '' : 's'}`, true);
      console.warn('City flood layer errors:', errors);
    } else {
      setStatus(activeText);
    }

    els.updatedLine.textContent = `Last update: ${new Date().toLocaleString()}`;
  } catch (error) {
    if (request !== state.reportRequest) return;
    console.error(error);
    setStatus(`Error: ${error.message}`, true);
  }
}

function setViewMode(mode) {
  state.mode = mode;
  window.dispatchEvent(new CustomEvent('deja-view-mode', {detail:{mode}}));
  els.liveViewBtn.classList.toggle('active', mode === 'live');
  els.archiveViewBtn.classList.toggle('active', mode === 'archive');
  els.archiveControls.hidden = mode !== 'archive';
  els.reportHeading.textContent = mode === 'archive' ? 'Archived CAD flood reports' : 'Active flood reports';
  els.autoRefreshToggle.disabled = mode === 'archive';
  configureAutoRefresh();
  if (mode === 'archive') loadArchive(els.archiveDate.value, { fitBounds: true });
  else refreshAll({ fitBounds: true });
}

async function loadArchive(date, { fitBounds = false } = {}) {
  if (!date) return;
  const request = ++state.reportRequest;
  window.dispatchEvent(new CustomEvent('deja-archive-date', {detail: {date}}));
  clearExtraArchiveMarkers();
  loadCityAlertArchive(date);
  loadVerifiedStreetwiseArchive(date);
  state.archiveDate = date;
  setStatus(`Loading archive for ${date}…`);
  clearMap();

  try {
    const response = await fetch(`data/events/${date}.json?ts=${Date.now()}`, { cache: 'no-store' });
    if (response.status === 404) throw new Error('No 21F incident catalog for this date. Other archived reports may still appear below and on the map.');
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const catalog = await response.json();
    if (request !== state.reportRequest) return;
    const reports = (catalog.events || []).map(normalizeArchivedEvent).filter(Boolean);
    reports.forEach(addReportToMap);
    state.reports = reports;
    state.layers[0].count = reports.length;
    renderReports();
    renderLayerControls();
    if (fitBounds) fitToReports(reports);

    const liveCount = reports.filter(report => report.sources['1']?.first_capture_utc).length;
    setStatus(`${reports.length} archived flood report${reports.length === 1 ? '' : 's'} for ${date}`);
    const catalogTime = formatActualTime(catalog.last_archive_run_utc);
    els.updatedLine.textContent = catalogTime ? `Catalog updated ${catalogTime} CT` : 'Catalog update time unknown';
    els.archiveStatus.textContent = `${liveCount} of ${reports.length} reports have a confirmed live capture.`;
  } catch (error) {
    if (request !== state.reportRequest) return;
    state.reports = [];
    state.layers[0].count = 0;
    renderReports();
    renderLayerControls();
    setStatus(error.message, true);
    els.updatedLine.textContent = 'Archive: unavailable';
    els.archiveStatus.textContent = error.message;
  }
}

function normalizeArchivedEvent(event) {
  if (typeof event.lat !== 'number' || typeof event.lon !== 'number') return null;
  return {
    id: event.event_id,
    layerId: 1,
    layerKey: 'flooding',
    layerLabel: 'Flooded Streets',
    layerColor: '#42a5ff',
    title: cleanValue(event.title || event.attributes?.Type || 'Flood report'),
    address: cleanValue(event.address),
    timeRaw: event.time_create,
    timeValue: event.time_create_utc ? new Date(event.time_create_utc).getTime() : parseArcGisTime(event.time_create),
    lat: event.lat,
    lng: event.lon,
    attributes: event.attributes || {},
    archive: true,
    sources: event.sources ?? (event.source_layer ? {[event.source_layer]: {}} : {}),
    absentBy: event.live_absent_by_utc,
  };
}

async function queryLayer(layer) {
  const params = new URLSearchParams({
    f: 'json',
    where: '1=1',
    returnGeometry: 'true',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: '*',
    outSR: '4326',
  });
  const url = `${SERVICE_URL}/${layer.id}/query?${params.toString()}`;

  const data = await fetchJson(url);
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));

  const features = Array.isArray(data.features) ? data.features : [];
  return features.map(feature => normalizeFeature(feature, layer)).filter(Boolean);
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

function normalizeFeature(feature, layer) {
  const attrs = feature.attributes || {};
  const geometry = feature.geometry || {};
  const latLng = getLatLng(geometry);
  if (!latLng) return null;

  const title = firstPresent(attrs, ['CommonName', 'commonname', 'Type', 'type', 'Description', 'description', 'Address', 'address']) || layer.label;
  const address = firstPresent(attrs, ['Address', 'address', 'Location', 'location', 'Street', 'street', 'Block', 'block']);
  const timeRaw = firstPresent(attrs, ['TimeCreate', 'timecreate', 'CreateDate', 'created_date', 'Created', 'created', 'Updated', 'LastUpdate']);
  const timeValue = parseArcGisTime(timeRaw);
  const id = firstPresent(attrs, ['OBJECTID', 'ObjectId', 'objectid', 'FID']) || `${layer.id}-${latLng.lat}-${latLng.lng}`;

  return {
    id,
    layerId: layer.id,
    layerKey: layer.key,
    layerLabel: layer.label,
    layerColor: layer.color,
    title: cleanValue(title),
    address: cleanValue(address),
    timeRaw,
    timeValue,
    lat: latLng.lat,
    lng: latLng.lng,
    attributes: attrs,
  };
}

function getLatLng(geometry) {
  if (typeof geometry.y !== 'number' || typeof geometry.x !== 'number') return null;
  if (Math.abs(geometry.x) <= 180 && Math.abs(geometry.y) <= 90) return { lat: geometry.y, lng: geometry.x };
  return webMercatorToLatLng(geometry.x, geometry.y);
}

function webMercatorToLatLng(x, y) {
  const lng = (x / 20037508.34) * 180;
  let lat = (y / 20037508.34) * 180;
  lat = (180 / Math.PI) * (2 * Math.atan(Math.exp((lat * Math.PI) / 180)) - Math.PI / 2);
  return { lat, lng };
}

function addReportToMap(report) {
  let group = state.layerGroups.get(report.layerId);
  if (!group) {
    group = L.layerGroup().addTo(map);
    state.layerGroups.set(report.layerId, group);
  }
  const marker = L.circleMarker([report.lat, report.lng], {
    radius: 8,
    color: '#ffffff',
    weight: 1.5,
    fillColor: report.layerColor,
    fillOpacity: 0.9,
  });
  marker.bindPopup(renderPopup(report));
  marker.on('click', () => highlightReport(report.id));
  marker.addTo(group);
  report.marker = marker;
}

function archiveSource(report) {
  const source = report.sources;
  return [
    source['1'] && (source['1'].first_capture_utc ? 'Confirmed live-layer capture' : 'Live-layer source recorded'),
    source['2'] && '24-hour CAD layer',
    source['3'] && 'Historical CAD flood report',
  ].filter(Boolean).join(' · ') || 'Source layer unknown';
}

function cadCaptureTime(value) {
  const time = formatActualTime(value);
  return time ? `${time} CT` : 'Unknown';
}

function renderPopup(report) {
  const time = formatTime(report.timeValue, report.timeRaw);
  const rows = [
    `<div class="popup-title">${escapeHtml(report.address || report.layerLabel)}</div>`,
    `<div class="popup-row"><strong>Reported</strong> ${escapeHtml(time || 'Unknown')}</div>`,
  ];
  if (report.archive) {
    const sources = report.sources;
    const details = [
      ['Source', archiveSource(report)],
      ...(sources['1'] ? [['First live capture', cadCaptureTime(sources['1'].first_capture_utc)],
        ['Last live capture', cadCaptureTime(sources['1'].last_capture_utc)]] : []),
      ...(sources['2'] ? [['24-hour layer capture', cadCaptureTime(sources['2'].first_capture_utc)]] : []),
      ...(sources['3'] ? [['Historical layer capture', cadCaptureTime(sources['3'].first_capture_utc)]] : []),
      ...(report.absentBy ? [['Absent at later live poll', cadCaptureTime(report.absentBy)]] : []),
      ['Flood duration', 'Unknown'],
      ['Water depth', 'Not reported in CAD fields'],
    ];
    rows.push(...details.map(([label, value]) =>
      `<div class="popup-row"><strong>${label}</strong> ${escapeHtml(value)}</div>`));
  }
  return rows.join('');
}

function renderReports() {
  els.reportCount.textContent = String(state.reports.length);
  if (!state.reports.length) {
    els.reportList.innerHTML = state.mode === 'archive'
      ? '<p class="muted">No archived CAD reports for this date.</p>'
      : '<p class="muted">No active flood reports returned.</p>';
    return;
  }
  els.reportList.innerHTML = state.reports.map((report) => {
    const time = formatTime(report.timeValue, report.timeRaw) || 'Time unavailable';
    const extra = pickInterestingAttributes(report.attributes);
    const archiveStatus = report.archive
      ? `<div class="report-archive-status">${escapeHtml(archiveSource(report))}
          ${report.absentBy ? `<br>Absent at later live poll ${escapeHtml(cadCaptureTime(report.absentBy))}` : ''}
          <br>Flood duration unknown</div>`
      : '';
    return `
      <article class="report-card" data-report-id="${escapeHtml(String(report.id))}">
        <div class="report-title">
          <span class="layer-dot" style="background:${report.layerColor}"></span>
          <span>${escapeHtml(report.address || report.layerLabel)}</span>
        </div>
        <div class="report-time">${escapeHtml(time)}</div>
        ${archiveStatus}
        ${extra ? `<div class="report-extra">${escapeHtml(extra)}</div>` : ''}
      </article>`;
  }).join('');

  document.querySelectorAll('.report-card').forEach((card) => {
    card.addEventListener('click', () => {
      const report = state.reports.find((candidate) => String(candidate.id) === card.dataset.reportId);
      if (!report) return;
      map.setView([report.lat, report.lng], Math.max(map.getZoom(), 15));
      report.marker?.openPopup();
    });
  });
}

function renderLayerControls() {
  els.layerControls.innerHTML = state.layers.map((layer) => {
    const count = typeof layer.count === 'number' ? layer.count : '—';
    return `
      <label class="layer-row">
        <input type="checkbox" data-layer-id="${layer.id}" ${layer.enabled ? 'checked' : ''} />
        <span>
          <span class="layer-name">${escapeHtml(layer.label)}</span>
          <span class="layer-meta">Rainwater MapServer/${layer.id}</span>
        </span>
        <span class="layer-count">${count}</span>
      </label>`;
  }).join('');

  els.layerControls.querySelectorAll('input[type="checkbox"]').forEach((input) => {
    input.addEventListener('change', () => {
      const layer = state.layers.find((candidate) => String(candidate.id) === input.dataset.layerId);
      if (!layer) return;
      layer.enabled = input.checked;
      refreshAll({ fitBounds: false });
    });
  });
}

function clearMap() {
  for (const group of state.layerGroups.values()) {
    group.clearLayers();
    map.removeLayer(group);
  }
  state.layerGroups.clear();
  state.layers.forEach((layer) => { layer.count = undefined; });
}

function fitToReports(reports) {
  const points = reports.map((report) => [report.lat, report.lng]);
  if (points.length) map.fitBounds(points, { padding: [30, 30], maxZoom: 14 });
}

function highlightReport(reportId) {
  document.querySelectorAll('.report-card').forEach((card) => {
    card.style.borderColor = card.dataset.reportId === String(reportId) ? 'var(--yellow)' : 'var(--border)';
  });
}

function configureAutoRefresh() {
  if (state.timer) window.clearInterval(state.timer);
  state.timer = state.mode === 'live' && els.autoRefreshToggle.checked
    ? window.setInterval(() => refreshAll({ fitBounds: false }), AUTO_REFRESH_MS)
    : null;
}

function setStatus(message, isError = false) {
  els.statusLine.textContent = message;
  els.statusLine.classList.toggle('error-text', isError);
}

function firstPresent(object, keys) {
  for (const key of keys) {
    const value = object[key];
    if (value !== null && value !== undefined && value !== '') return value;
  }
  return null;
}

function cleanValue(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function parseArcGisTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number'
    ? (value < 10_000_000_000 ? value * 1000 : value)
    : new Date(value).getTime();
  if (Number.isNaN(ms)) return null;

  // Streetwise stores New Orleans wall-clock time in a UTC-shaped ArcGIS value.
  // Reinterpret it in America/Chicago so CDT/CST are handled automatically.
  return reinterpretUtcWallClock(ms, 'America/Chicago');
}

function reinterpretUtcWallClock(ms, timeZone) {
  let corrected = ms;
  for (let index = 0; index < 2; index += 1) {
    corrected = ms - getTimeZoneOffsetMs(new Date(corrected), timeZone);
  }
  return corrected;
}

function getTimeZoneOffsetMs(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const representedAsUtc = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    Number(values.hour),
    Number(values.minute),
    Number(values.second),
  );
  return Math.round((representedAsUtc - date.getTime()) / 60_000) * 60_000;
}

function formatTime(timeValue, raw) {
  if (timeValue) return new Date(timeValue).toLocaleString('en-US', { timeZone: 'America/Chicago' });
  if (raw) return String(raw);
  return '';
}

function formatActualTime(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleString('en-US', { timeZone: 'America/Chicago' });
}

function pickInterestingAttributes(attrs) {
  const skip = new Set(['OBJECTID', 'ObjectId', 'objectid', 'Shape', 'Shape_Length', 'Shape_Area', 'Address', 'CommonName', 'TimeCreate']);
  const item = Object.entries(attrs).find(([key, value]) => !skip.has(key) && value !== null && value !== undefined && value !== '' && (typeof value === 'string' || typeof value === 'number'));
  return item ? `${item[0]}: ${item[1]}` : '';
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

/* City flood alerts are archived and presented separately from CAD 21F events.
 * Their first-seen time is the capture time, not the alert's issuance time.
 */
async function loadCityAlertArchive(date) {
  const target = document.getElementById('alertArchive');
  if (!target) return;
  target.textContent = 'Checking City alert archive…';
  try {
    const response = await fetch('data/city_alerts/' + encodeURIComponent(date) + '.json?ts=' + Date.now(), {cache:'no-store'});
    if (response.status === 404) {
      target.textContent = 'No City-alert archive file for this date (capture may not have started yet).';
      return;
    }
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const payload = await response.json();
    const alerts = payload.alerts || [];
    if (state.mode === 'archive' && els.archiveDate.value === date) {
      alerts.forEach(alert => {
        const coordinates = archiveFeaturePoint(alert.feature);
        if (coordinates) addExtraArchiveMarker(coordinates, 'City flood alert', 'First captured: ' + formatActualTime(alert.first_seen_utc));
      });
    }
    const escape = (value) => escapeHtml(String(value ?? ''));
    const body = alerts.map(a => {
      const attrs = a.feature?.attributes || a.feature?.properties || a.feature || {};
      const location = ['CommonName','Name','name','Location','location','Address','address','Site','site_name']
        .map(key => attrs[key]).find(value => value != null && value !== '') || 'Location not provided';
      const description = ['Status','status','Message','message','Description','description','Alert','alert']
        .map(key => attrs[key]).find(value => value != null && value !== '') || 'No description provided';
      return '<article class="city-alert-entry"><strong>' + escape(location) + '</strong><div>' +
        escape(description) + '</div><small>First captured: ' + escape(formatActualTime(a.first_seen_utc)) +
        ' · ' + (a.active_at_last_poll ? 'Active at last poll' : 'No longer in current response') + '</small></article>';
    }).join('');
    target.innerHTML = '<h3>City flood alerts (' + alerts.length + ')</h3>' +
      (body || '<p class="muted">No City flood alerts captured for this date.</p>') +
      '<p class="muted">Separate from 21F incidents; capture began after the original October 31 investigation. Times are capture times.</p>';
  } catch (error) {
    target.textContent = 'City alert archive unavailable: ' + error.message;
  }
}

/* Screenshot-supported observations are explicitly labeled; never claimed to
 * be 21F CAD events or automatically captured City API records. */
async function loadVerifiedStreetwiseArchive(date) {
  const target = document.getElementById('verifiedStreetwiseArchive');
  if (!target) return;
  target.textContent = '';
  try {
    const response = await fetch('data/verified_streetwise/' + encodeURIComponent(date) + '.json?ts=' + Date.now(), {cache:'no-store'});
    if (!response.ok) return;
    const payload = await response.json();
    const rows = Array.isArray(payload.records) ? payload.records : [];
    if (!rows.length) return;
    if (state.mode === 'archive' && els.archiveDate.value === date) {
      rows.forEach(item => {
        const p = item.coordinates;
        if (p && Number.isFinite(p.lat) && Number.isFinite(p.lon)) {
          addExtraArchiveMarker([p.lat,p.lon], item.location, item.status + ' · ' +
            formatActualTime(item.reported_time_local) + ' · Approximate landmark position (screenshot evidence)');
        }
      });
    }
    target.innerHTML = '<h3>Screenshot-verified Streetwise listings (' + rows.length + ')</h3>' +
      rows.map(item => '<article class="city-alert-entry"><strong>' + escapeHtml(item.location) + '</strong><div>' +
        escapeHtml(item.status) + ' · ' + escapeHtml(formatActualTime(item.reported_time_local)) +
        '</div><small>Source: user-provided Streetwise screenshot. Not an automatically captured 21F/CAD record.</small></article>').join('');
  } catch (error) {
    target.textContent = 'Screenshot-supported records unavailable.';
  }
}

function clearExtraArchiveMarkers() {
  extraArchiveMarkers.clearLayers();
}
function addExtraArchiveMarker(coordinates, title, description) {
  const marker = L.circleMarker(coordinates, {
    radius: 9, color: '#fff', weight: 1.7, fillColor: '#42a5ff', fillOpacity: 0.95
  });
  marker.bindPopup('<strong>' + escapeHtml(title) + '</strong><div>' + escapeHtml(description) + '</div>');
  marker.addTo(extraArchiveMarkers);
  if (state.mode === 'archive') {
    const bounds = extraArchiveMarkers.getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, {padding:[50,50], maxZoom:14});
  }
  return marker;
}
function archiveFeaturePoint(feature) {
  const geometry = feature?.geometry || {};
  if (Number.isFinite(geometry.x) && Number.isFinite(geometry.y)) {
    const p = getLatLng(geometry);
    return p ? [p.lat,p.lng] : null;
  }
  if (geometry.type === 'Point' && Array.isArray(geometry.coordinates)) {
    const [lon,lat] = geometry.coordinates;
    if (Number.isFinite(lon) && Number.isFinite(lat)) return [lat,lon];
  }
  return null;
}
