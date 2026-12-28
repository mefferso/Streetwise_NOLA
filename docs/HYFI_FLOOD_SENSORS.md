# New Orleans Hyfi flood sensors

Déjà Flood has an optional Hyfi overlay in the live view. Open a site marker for its City status, latest raw reading, observation age, and 6-, 24-, 48-, or 72-hour hydrograph. The map legend describes data availability. Recent readings can be positive, zero, or negative. The depth, roadway flood state, and closure state at a location require additional information.

## Public source verification

- On December 28, 2026, the [City's Hyfi point layer](https://eocgis.nola.gov/server/rest/services/HYFI/MapServer/0) returned **56 records for 56 distinct `site` IDs**. Its query accepted unauthenticated HTTPS GET requests and returned `Access-Control-Allow-Origin: https://mefferso.github.io` for the Pages origin. The September 11 probe explicitly requested 50 records and recorded `exceededTransferLimit: true`, so 50 was a response limit in that probe.
- City status strings normalized to **43 installed, 9 maintenance required, and 4 temporarily offline**. The first December capture had 13 null, 35 negative, 8 positive, and no zero `water_level` values. Seven site records carried older timestamps, from February 2025 to September 2026. A City status of Installed describes the site record. Recent usable telemetry additionally requires a valid recent timestamp and a finite reading.
- The [companion table](https://eocgis.nola.gov/server/rest/services/HYFI/MapServer/1) contained the same 56 site rows and values except for generated object IDs. The public map layer and table advertise neither time-series settings nor related history. A site-filtered descending timestamp query returned one row. Filtering for old observations selected seven sites with old latest readings. A `historicMoment` query for September still returned December readings. The corresponding FeatureServer returned an ArcGIS service error. A public ArcGIS Online catalog search by service URL found no associated item. No public history suitable for backfill was identified.
- The City publishes numeric epoch milliseconds with no ArcGIS time-zone metadata. The September 11 probe, committed at 15:26 UTC, contains the latest stamp encoded as 10:15 UTC-shaped time. The December 28 snapshot served around 18:50 UTC contained the latest stamp encoded as 12:45. Both match New Orleans wall time if interpreted in America/Chicago. The UI labels that interpretation as inferred. Raw archive timestamps are untouched. The UI excludes ambiguous fall-back, nonexistent spring-forward, invalid, and excessively future-dated times from freshness claims.
- [Hyfi's vendor material](https://www.hyfi.io/how-it-works) describes measurements at least every 10 minutes and configurable vertical datums, including NAVD88 as an example. Those statements describe the product. The [City's integration announcement](https://nola.gov/next/mayors-office/news/articles/december-2024/2024-12-05-the-city-of-new-orleans,-united-way-and-verizon-announce-the-integration-of-hyfi-flood-se/) describes the Streetwise pipeline without specifying the public layer's reporting interval, latency, units, or datum.
- Thirty-second polling captured one **15-minute advance** for 49 sites, from 12:45:02 to 13:00:02 Central wall time. Fourteen sites changed a finite reading. The public response still had the earlier batch at 19:03:52 UTC and had the newer batch at 19:04:23 UTC. Under the inferred clock interpretation, the observed publication lag for that batch was **3 minutes 50 seconds to 4 minutes 21 seconds**. This one transition provides a spot check of the public layer. Long-term publication timing and individual device cadence remain unverified.

## Measurement and quality limits

| Public field | Verified representation and handling |
| --- | --- |
| `site` | Stable identifier used in the public snapshots and for deduplication. `ESRI_OID` differs between the point layer and table. |
| `timestamp` | ArcGIS date returned as epoch milliseconds. Local clock interpretation is inferred from the published snapshots. |
| `water_level` | Nullable, signed numeric field. The public layer gives no unit, sign convention, dry threshold, or vertical reference. |
| `bed_height`, `sensor_height` | Numeric site fields, often signed. Their units, reference surfaces, and relationship to `water_level` are unspecified. |
| `site_status`, `mount_type` | City status and mounting metadata. The layer exposes no per-observation quality flag. Any additional attributes from the service are preserved by the collector. |
| Geometry | Horizontal WGS 84 coordinates returned by ArcGIS. The coordinate system does not specify a water-level datum. |

A null value is missing. Finite negative values remain signed raw measurements, and a zero is retained as zero. Strings and non-finite values are excluded from plots. With a reachable feed, offline status takes priority. A valid observation older than 45 minutes is stale. A recent reading requires Installed status, a finite measurement, and a usable timestamp. On a failed request, the map retains the last known site locations and labels the feed and markers unavailable until a successful refresh.

Hydrographs show individual published readings from Installed sites as points. Gaps remain gaps. Trend arrows describe the direction of change between consecutive available captures, at most 45 minutes apart, with usable readings and matching reported bed height, sensor height, and mount type. The City feed may omit intermediate readings, and small changes can reflect measurement noise. A separate validation step with the City or Hyfi must establish the fields, units, datum, sensor-to-reference relationship, site-specific roadway reference, and quality criteria before enabling depth conversion or dry/flooded classification.

## Collection and research archive

[Hyfi observations](../.github/workflows/hyfi.yml) schedules a capture every 10 minutes. GitHub Actions dispatch delays and upstream publication may cause gaps. The archive lives in `data/hyfi/YYYY-MM-DD.jsonl`, partitioned by the original feed's calendar date. It is independent of the 21F incidents, underpass gauges, and City alerts. Each compact JSON line contains the capture timestamp in UTC, unit metadata (`null` means unspecified), and the original ArcGIS features, including attributes and geometry. Rows with missing or malformed timestamps are preserved in `undated.jsonl` and excluded from time plots.

Deduplication uses the exact `site` and raw `timestamp`; undated rows are deduplicated by content ignoring generated object IDs. The collector keeps the first version of a conflicting timestamp and logs the number of conflicts. Repeated snapshots produce no file changes or commits. Empty, failed, and incomplete queries produce no observation writes. Old latest readings retained on the first poll do not provide a continuous historical record.

GitHub Pages reads these rolling archives from the public repo's raw `main` files. This lets hydrographs see new data even when a token-authored archive push does not trigger a Pages rebuild. The UI requests only the days in the selected period and reports history fetch failures separately.

```bash
python scripts/archive_hyfi.py --check
python scripts/archive_hyfi.py --directory /path/to/test/archive
python -m unittest discover -s tests
node --test tests/test_hyfi.mjs
```

## Historical playback

Select a CAD archive date, enable the Hyfi layer, and move **Hyfi playback time** through the selected Central-time day. CAD shows the full selected day. The slider sets the time for Hyfi markers and all four hydrograph periods. Spring and fall clock changes produce 23- and 25-hour playback days, respectively. Legacy sensor times that are ambiguous during the repeated hour are treated as untimed.

Playback uses the most recent eligible archived observation per site. Both its observation time and its actual archive capture time must be at or before the selected time. This preserves the delay before a reading became available in our archive. Untimed site records can show site status with observation time unavailable. Old observations remain visibly stale, days with no captures are labeled, and the browser never fills gaps from the live feed. The December 22, 2026 event predates Hyfi collection.

The collector maintains `data/hyfi/index.json` from the JSONL partitions so playback can find earlier site observations without downloading every day. To rebuild that index from retained data, run `python scripts/archive_hyfi.py --index-only`.
