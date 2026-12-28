export const HYFI_QUERY = 'https://eocgis.nola.gov/server/rest/services/HYFI/MapServer/0/query';
export const STALE_MS = 45 * 60_000;
const DAY_MS = 86_400_000;
const FUTURE_MS = 5 * 60_000;
const zones = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago', timeZoneName: 'longOffset',
});
const convertedTimes = new Map();

function offsetAt(ms) {
  const offset = zones.formatToParts(ms).find(part => part.type === 'timeZoneName').value;
  const [, sign, hours, minutes] = /^GMT([+-])(\d\d):(\d\d)$/.exec(offset);
  return (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60_000;
}

// The City's values track Central wall time encoded as epoch milliseconds.
// Use both potential offsets and reject nonexistent or ambiguous DST times.
export function observationTime(raw) {
  if (!Number.isInteger(raw) || raw < 946684800000 || raw >= 4102444800000) return null;
  if (convertedTimes.has(raw)) return convertedTimes.get(raw);
  const offsets = new Set([offsetAt(raw - DAY_MS), offsetAt(raw + DAY_MS)]);
  const matches = Array.from(offsets, offset => raw - offset)
    .filter(instant => instant + offsetAt(instant) === raw);
  const time = matches.length === 1 ? matches[0] : null;
  if (convertedTimes.size >= 2048) convertedTimes.delete(convertedTimes.keys().next().value);
  convertedTimes.set(raw, time);
  return time;
}

export function normalize(feature) {
  const a = feature?.attributes;
  if (typeof a?.site !== 'string' || !a.site.trim()) return null;
  const rawStatus = typeof a.site_status === 'string' ? a.site_status : '';
  const status = rawStatus.toLowerCase().replaceAll(/\s+/g, '');
  const {x, y} = feature.geometry ?? {};
  const latitude = y ?? a.latitude;
  const longitude = x ?? a.longitude;
  const location = Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
    Number.isFinite(longitude) && Math.abs(longitude) <= 180 ? [latitude, longitude] : null;

  return {
    id: a.site, name: a.site_name || a.site, status, rawStatus, location,
    rawTime: a.timestamp, time: observationTime(a.timestamp),
    value: Number.isFinite(a.water_level) ? a.water_level : null,
    bedHeight: a.bed_height, sensorHeight: a.sensor_height, mount: a.mount_type,
  };
}

export function sensorState(sensor, now, reachable = true) {
  if (!reachable) return 'unavailable';
  if (sensor.status === 'offlinetemporarily' || sensor.status === 'offline') return 'offline';
  if (sensor.time === null || sensor.time > now + FUTURE_MS) return 'unavailable';
  if (now - sensor.time > STALE_MS) return 'stale';
  return sensor.status === 'installed' && sensor.value !== null ? 'reading' : 'unavailable';
}

export async function request(url, fetcher = fetch) {
  const response = await fetcher(url, {cache: 'no-store', signal: AbortSignal.timeout(12_000)});
  if (!response.ok) throw Object.assign(new Error('HTTP ' + response.status), {status: response.status});
  return response;
}

export async function fetchSensors(fetcher = fetch) {
  const latest = new Map();
  const oids = new Set();
  let truncated;
  do {
    const params = new URLSearchParams({
      f: 'json', where: '1=1', outFields: '*', returnGeometry: 'true', outSR: 4326,
      orderByFields: 'ESRI_OID ASC', resultOffset: oids.size, resultRecordCount: 1000,
    });
    const response = await request(HYFI_QUERY + '?' + params, fetcher);
    const payload = await response.json();
    if (payload?.error || !Array.isArray(payload?.features) || !payload.features.length) {
      throw new Error('Invalid Hyfi response');
    }
    const fields = new Set(payload.fields?.map(field => field.name));
    if (!['site', 'timestamp', 'water_level'].every(field => fields.has(field))) {
      throw new Error('Hyfi response is missing expected fields');
    }
    for (const feature of payload.features) {
      const sensor = normalize(feature);
      const oid = feature?.attributes?.ESRI_OID;
      if (!sensor || oid == null || oids.has(oid)) throw new Error('Invalid or repeated Hyfi record');
      oids.add(oid);
      const prior = latest.get(sensor.id);
      if (!prior || (sensor.time ?? -Infinity) > (prior.time ?? -Infinity)) latest.set(sensor.id, sensor);
    }
    truncated = payload.exceededTransferLimit;
  } while (truncated);
  return Array.from(latest.values());
}

export function archiveDays(now, hours) {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const first = Date.parse(day.format(now - hours * 3_600_000));
  const last = Date.parse(day.format(now));
  const dates = [];
  for (let time = first; time <= last; time += DAY_MS) dates.push(new Date(time).toISOString().slice(0, 10));
  return dates;
}

export function centralDayBounds(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const raw = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(raw) || new Date(raw).toISOString().slice(0, 10) !== date) return null;
  const start = observationTime(raw);
  const end = observationTime(raw + DAY_MS);
  return start === null || end === null ? null : {start, end};
}

export function parseArchive(text) {
  return text.split('\n').filter(Boolean).flatMap(line => {
    const batch = JSON.parse(line);
    if (!Array.isArray(batch.observations)) throw new Error('Invalid Hyfi archive');
    const capturedAt = Date.parse(batch.captured_at_utc);
    return batch.observations.map(normalize).filter(Boolean).map(obs => ({...obs, capturedAt}));
  });
}

function availableAt(obs, at) {
  return Number.isFinite(obs.capturedAt) && obs.capturedAt <= at &&
    (obs.time === null || obs.time <= at);
}

export function latestHistorical(observations, at) {
  const latest = new Map();
  for (const obs of observations) {
    if (!availableAt(obs, at)) continue;
    const previous = latest.get(obs.id);
    if (!previous || (obs.time ?? -Infinity) > (previous.time ?? -Infinity) ||
        (obs.time === previous.time && obs.capturedAt > previous.capturedAt)) {
      latest.set(obs.id, obs);
    }
  }
  return latest;
}

export async function historicalSnapshot(index, date, at, load) {
  const partitions = Object.keys(index).filter(day => day !== 'undated' && day <= date).sort().reverse();
  if (index.undated) partitions.push('undated');
  const eligibleSites = partition => Object.entries(index[partition].sites)
    .filter(([, first]) => Date.parse(first) <= at).map(([site]) => site);
  const hasCaptures = Object.values(index).some(entry => entry.capture_days.includes(date));
  const latest = new Map();
  const untimed = new Map();
  let partial = false;
  for (const partition of partitions) {
    if (eligibleSites(partition).every(site => latest.has(site))) continue;
    try {
      const rows = await load(partition);
      if (!rows.length) partial = true;
      for (const [site, obs] of latestHistorical(rows, at)) {
        if (obs.time === null) {
          const previous = untimed.get(site);
          if (!previous || obs.capturedAt > previous.capturedAt) untimed.set(site, obs);
        } else if (!latest.has(site)) {
          latest.set(site, obs);
        }
      }
    } catch {
      partial = true;
    }
  }
  for (const [site, obs] of untimed) if (!latest.has(site)) latest.set(site, obs);
  return {sensors: Array.from(latest.values()), hasCaptures, partial};
}

export function windowSeries(observations, sensor, now, hours, historical = false) {
  const samples = new Map();
  const start = now - hours * 3_600_000;
  for (const obs of historical ? observations : [...observations, sensor]) {
    if (obs.id === sensor.id && obs.time !== null && obs.time >= start && obs.time <= now &&
        (!historical || availableAt(obs, now))) {
      samples.set(obs.rawTime, obs);
    }
  }
  return Array.from(samples.values()).sort((a, b) => a.time - b.time);
}

export function readingTrend(series, sensor, now) {
  const [previous, latest] = series.slice(-2);
  if (!latest || latest.rawTime !== sensor.rawTime || sensorState(latest, now) !== 'reading' ||
      previous.value === null || previous.status !== 'installed' ||
      latest.time - previous.time > STALE_MS ||
      latest.bedHeight !== previous.bedHeight || latest.sensorHeight !== previous.sensorHeight ||
      latest.mount !== previous.mount) return '';
  if (latest.value > previous.value) return '↑ Rising raw reading';
  if (latest.value < previous.value) return '↓ Falling raw reading';
  return 'Raw reading steady';
}
