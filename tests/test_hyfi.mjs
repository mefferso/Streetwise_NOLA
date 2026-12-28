import assert from 'node:assert/strict';
import test from 'node:test';

import {
  STALE_MS, archiveDays, centralDayBounds, fetchSensors, historicalSnapshot, latestHistorical, normalize, observationTime, parseArchive, readingTrend,
  sensorState, windowSeries,
} from '../hyfi-data.mjs';

const raw = Date.parse('2026-12-28T12:45:02Z');
const instant = Date.parse('2026-12-28T18:45:02Z');
const now = instant + 180_000;
function feature(fields = {}) {
  return {attributes: {
    site: 'ABCD', site_name: 'New Orleans test site', site_status: 'Installed',
    water_level: -0.125, timestamp: raw, bed_height: -1.5, sensor_height: 3.2, ESRI_OID: 1, ...fields,
  }, geometry: {x: -90.1, y: 30}};
}
function payload(rows, exceededTransferLimit = false) {
  return {features: rows, exceededTransferLimit, fields: ['site', 'timestamp', 'water_level'].map(name => ({name}))};
}

test('timestamps convert winter and summer wall time and reject ambiguous or invalid values', () => {
  assert.equal(observationTime(raw), instant);
  assert.equal(observationTime(Date.parse('2026-09-11T10:15:02Z')), Date.parse('2026-09-11T15:15:02Z'));
  for (const invalid of ['2026-12-28T12:45:02Z', null, raw / 1000,
    Date.parse('2026-11-01T01:30:00Z'), Date.parse('2026-03-08T02:30:00Z')]) {
    assert.equal(observationTime(invalid), null);
  }
  assert.deepEqual(archiveDays(Date.parse('2026-12-29T01:00:00Z'), 24), ['2026-12-27', '2026-12-28']);
});

test('keeps signed values and zero without inferring units or flood state', () => {
  assert.equal(normalize(feature()).value, -0.125);
  assert.equal(normalize(feature({water_level: 0})).value, 0);
  for (const value of [null, '', '1.1', Infinity]) {
    assert.equal(normalize(feature({water_level: value})).value, null);
  }
});

test('offline, missing, unknown, future, stale and recent observations are distinct', () => {
  const sensor = fields => normalize(feature(fields));
  assert.equal(sensorState(sensor({}), now), 'reading');
  assert.equal(sensorState(sensor({}), instant + STALE_MS + 1), 'stale');
  assert.equal(sensorState(sensor({}), instant - 301_000), 'unavailable');
  assert.equal(sensorState(sensor({water_level: null}), now), 'unavailable');
  assert.equal(sensorState(sensor({timestamp: null}), now), 'unavailable');
  assert.equal(sensorState(sensor({site_status: 'new status'}), now), 'unavailable');
  assert.equal(sensorState(sensor({site_status: 'Maintenance required'}), now), 'unavailable');
  assert.equal(sensorState(sensor({site_status: 'Offlinetemporarily', timestamp: null}), now), 'offline');
  assert.equal(sensorState(sensor({}), now, false), 'unavailable');
});

test('deduplicates by raw timestamp and derives trends from consecutive usable raw readings', () => {
  const sensor = normalize(feature());
  const prior = normalize(feature({timestamp: raw - 900_000, water_level: -0.25}));
  const repeat = normalize(feature({water_level: 500}));
  const unrelated = normalize(feature({site: 'different'}));
  const wrongMount = {...prior, mount: 'different'};
  const series = windowSeries([prior, repeat, unrelated], sensor, now, 6);
  assert.deepEqual(series, [prior, sensor]);
  assert.equal(readingTrend(series, sensor, now), '↑ Rising raw reading');
  assert.equal(readingTrend([{...prior, value: 0}, sensor], sensor, now), '↓ Falling raw reading');
  const missing = {...prior, rawTime: raw - 600_000, time: instant - 600_000, value: null};
  assert.equal(readingTrend([prior, missing, sensor], sensor, now), '');
  assert.equal(readingTrend([{...prior, time: instant - STALE_MS - 1}, sensor], sensor, now), '');
  assert.equal(readingTrend([wrongMount, sensor], sensor, now), '');
  assert.equal(readingTrend([sensor], sensor, now), '');
});

test('normalizes original records in archive batches without making up measurements', () => {
  const input = JSON.stringify({observations: [feature({water_level: null}), feature({site: 'EFGH'})]}) + '\n';
  assert.deepEqual(parseArchive(input).map(sensor => sensor.value), [null, -0.125]);
  assert.throws(() => parseArchive('{"missing": []}\n'), /Invalid Hyfi archive/);
});

test('follows transfer limits and rejects HTTP, ArcGIS and partial-schema failures', async () => {
  const urls = [];
  const fetcher = async url => {
    urls.push(new URL(url));
    return {ok: true, json: async () => urls.length === 1
      ? payload([feature()], true)
      : payload([feature({site: 'EFGH', ESRI_OID: 2})])};
  };
  assert.equal((await fetchSensors(fetcher)).length, 2);
  assert.equal(urls[1].searchParams.get('resultOffset'), '1');
  await assert.rejects(fetchSensors(async () => ({ok: false, status: 503})), /HTTP 503/);
  await assert.rejects(fetchSensors(async () => ({ok: true, json: async () => ({error: {code: 500}})})), /Invalid Hyfi response/);
  await assert.rejects(fetchSensors(async () => ({ok: true, json: async () => payload([feature()], true)})), /repeated Hyfi record/);
});

test('historical selection and hydrographs exclude future and late-captured readings', () => {
  const known = {...normalize(feature()), capturedAt: instant};
  const late = {...normalize(feature({timestamp: raw + 1000})), capturedAt: now + 1000};
  const future = {...normalize(feature({timestamp: raw + 240_000})), capturedAt: now};
  const currentOnly = normalize(feature({timestamp: raw + 30_000, water_level: 999}));
  assert.deepEqual([...latestHistorical([known, late, future, currentOnly], now).values()], [known]);
  for (const hours of [6, 24, 48, 72]) {
    assert.deepEqual(windowSeries([known, late, future, currentOnly], currentOnly, now, hours, true), [known]);
  }
  assert.deepEqual(windowSeries([], currentOnly, now, 6, true), []);
});

test('historical snapshot finds earlier stale observations, missing values and undated sites', async () => {
  const first = new Date(instant).toISOString();
  const index = {
    '2026-12-27': {capture_days: ['2026-12-27'], sites: {OLD: first}},
    '2026-12-28': {capture_days: ['2026-12-28'], sites: {ABCD: first, OLD: first}},
    '2026-12-29': {capture_days: ['2026-12-29'], sites: {FUTURE: first}},
    undated: {capture_days: ['2026-12-28'], sites: {UNDATED: first}},
  };
  const known = {...normalize(feature({water_level: null})), capturedAt: instant};
  const stale = {...normalize(feature({site: 'OLD', timestamp: raw - 86_400_000})), capturedAt: instant};
  const later = {...normalize(feature({site: 'OLD', timestamp: raw + 300_000})), capturedAt: now};
  const undated = {...normalize(feature({site: 'UNDATED', timestamp: null})), capturedAt: instant};
  const rows = {'2026-12-28': [known, later], '2026-12-27': [stale], undated: [undated]};
  const queried = [];
  const load = async day => {
    queried.push(day);
    return rows[day];
  };
  const snapshot = await historicalSnapshot(index, '2026-12-28', now, load);
  assert.deepEqual(queried, ['2026-12-28', '2026-12-27', 'undated']);
  assert.deepEqual(snapshot, {sensors: [known, stale, undated], hasCaptures: true, partial: false});
  assert.deepEqual(snapshot.sensors.map(sensor => sensorState(sensor, now)), ['unavailable', 'stale', 'unavailable']);
  const before = await historicalSnapshot(index, '2026-12-22', Date.parse('2026-12-23T05:59:00Z'), load);
  assert.deepEqual(before, {sensors: [], hasCaptures: false, partial: false});
});

test('Central playback ranges span both DST transitions without overlapping adjacent days', () => {
  const winter = centralDayBounds('2026-12-28');
  assert.equal(winter.start, Date.parse('2026-12-28T06:00:00Z'));
  assert.equal(winter.end, centralDayBounds('2026-12-29').start);
  const spring = centralDayBounds('2026-03-08');
  const fall = centralDayBounds('2026-11-01');
  assert.equal((spring.end - spring.start) / 3_600_000, 23);
  assert.equal((fall.end - fall.start) / 3_600_000, 25);
  assert.equal(fall.end, centralDayBounds('2026-11-02').start);
  assert.equal(centralDayBounds('2026-02-30'), null);
});
