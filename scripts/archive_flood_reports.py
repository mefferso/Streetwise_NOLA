#!/usr/bin/env python3
"""Archive New Orleans CAD flood reports from the City's Rainwater service.

The original Streetwise_Live flood layer stopped returning features after July
11, 2026, and the replacement Staging/Flood_Events layers did not contain newer
records.  The Rainwater/Flooding MapServer exposes live, last-24-hour, and
all-time 21F layers.  Poll the first two frequently and reconcile recent history
daily so short-lived events are not lost.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

SERVICE_URL = "https://eocgis.nola.gov:6443/arcgis/rest/services/Rainwater/Flooding/MapServer"
LIVE_LAYER_ID = 1          # Flooded Streets (Live 21F)
RECENT_LAYER_ID = 2        # 21F Last 24 Hours
HISTORIC_LAYER_ID = 3      # 21F Historical All Time
LOCAL_ZONE = ZoneInfo("America/Chicago")
OUT_DIR = Path("data")
ARCHIVE_DIR = OUT_DIR / "archive"
EVENTS_DIR = OUT_DIR / "events"
LATEST_PATH = OUT_DIR / "latest_flood_reports.json"
INDEX_PATH = OUT_DIR / "archive_index.json"
HISTORIC_STATE_PATH = OUT_DIR / "historic_sync_state.json"
HEARTBEAT_INTERVAL_SECONDS = 6 * 60 * 60
HISTORIC_SYNC_INTERVAL_SECONDS = 24 * 60 * 60
HISTORIC_LOOKBACK_DAYS = 180
PAGE_SIZE = 1000

COMMENT_TIMESTAMP_RE = re.compile(
    r"(20\d{2})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?"
)


def build_query_url(layer_id: int, *, offset: int = 0) -> str:
    params = {
        "f": "json",
        "where": "1=1",
        "returnGeometry": "true",
        "spatialRel": "esriSpatialRelIntersects",
        "outFields": "*",
        "outSR": "4326",
        "resultOffset": str(offset),
        "resultRecordCount": str(PAGE_SIZE),
        # The historical view contains repeated OIDs. A stable secondary sort
        # makes offset pagination deterministic even when the view is imperfect.
        "orderByFields": "TimeCreate ASC,ESRI_OID ASC",
    }
    return f"{SERVICE_URL}/{layer_id}/query?{urllib.parse.urlencode(params)}"


def fetch_json(url: str) -> dict[str, Any]:
    request = urllib.request.Request(url, headers={"User-Agent": "Streetwise-NOLA-Archive/4.0"})
    with urllib.request.urlopen(request, timeout=45) as response:
        data = json.loads(response.read().decode("utf-8"))
    if "error" in data:
        raise RuntimeError(json.dumps(data["error"], indent=2))
    return data


def fetch_layer(layer_id: int) -> list[dict[str, Any]]:
    features: list[dict[str, Any]] = []
    offset = 0
    while True:
        data = fetch_json(build_query_url(layer_id, offset=offset))
        page = data.get("features")
        if not isinstance(page, list) or (not page and data.get("exceededTransferLimit")):
            raise ValueError(f"Layer {layer_id} returned an incomplete or invalid feature page")
        features.extend(page)
        if not data.get("exceededTransferLimit") and len(page) < PAGE_SIZE:
            break
        if not page:
            break
        offset += len(page)
    return features


def web_mercator_to_latlon(x: float, y: float) -> tuple[float, float]:
    lon = (x / 20037508.34) * 180.0
    lat = (y / 20037508.34) * 180.0
    lat = (180.0 / math.pi) * (2.0 * math.atan(math.exp((lat * math.pi) / 180.0)) - math.pi / 2.0)
    return lat, lon


def get_latlon(geometry: dict[str, Any]) -> tuple[float | None, float | None]:
    x, y = geometry.get("x"), geometry.get("y")
    if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
        return None, None
    if abs(x) <= 180 and abs(y) <= 90:
        return float(y), float(x)
    return web_mercator_to_latlon(float(x), float(y))


def first_present(attrs: dict[str, Any], keys: list[str]) -> Any:
    for key in keys:
        value = attrs.get(key)
        if value not in (None, ""):
            return value
    return None


def parse_local_datetime(value: Any, *, value_is_utc: bool = False) -> datetime | None:
    if value in (None, ""):
        return None
    if isinstance(value, (int, float)):
        seconds = float(value) / 1000 if float(value) > 10_000_000_000 else float(value)
        parsed = datetime.fromtimestamp(seconds, timezone.utc)
        if value_is_utc:
            return parsed.astimezone(LOCAL_ZONE)
        # City CAD's TimeCreate is a New Orleans wall clock serialized as if it
        # were UTC. Preserve the displayed clock fields, then attach the zone.
        return parsed.replace(tzinfo=None).replace(tzinfo=LOCAL_ZONE)

    text = str(value).strip()
    if not text:
        return None

    # ISO-like values first.
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=LOCAL_ZONE)
        elif not value_is_utc:
            parsed = parsed.replace(tzinfo=None).replace(tzinfo=LOCAL_ZONE)
        return parsed.astimezone(LOCAL_ZONE)
    except ValueError:
        pass

    for fmt in (
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%m/%d/%Y %I:%M:%S %p",
        "%m/%d/%Y %I:%M %p",
        "%m/%d/%Y %H:%M:%S",
        "%m/%d/%Y %H:%M",
    ):
        try:
            return datetime.strptime(text, fmt).replace(tzinfo=LOCAL_ZONE)
        except ValueError:
            continue
    return None


def event_datetime(attrs: dict[str, Any]) -> datetime | None:
    # The newer Flood_Events service often embeds the incident timestamp in
    # Comments. Prefer that over TimeClosed so events land on the day they began.
    comments = str(attrs.get("Comments") or "")
    match = COMMENT_TIMESTAMP_RE.search(comments)
    if match:
        year, month, day, hour, minute, second = match.groups()
        return datetime(
            int(year), int(month), int(day), int(hour), int(minute), int(second or 0),
            tzinfo=LOCAL_ZONE,
        )

    for key in (
        "TimeCreateUTC", "TimeCreate", "OpenedDateTime", "openedDateTime",
        "TimeClosed", "closedDateTime", "ClosedDateTime",
    ):
        parsed = parse_local_datetime(attrs.get(key), value_is_utc=(key == "TimeCreateUTC"))
        if parsed:
            return parsed
    return None


def local_wall_clock_epoch_ms(when: datetime) -> int:
    """Serialize local clock fields in the same UTC-shaped form as City CAD."""
    wall_clock = when.astimezone(LOCAL_ZONE).replace(tzinfo=timezone.utc)
    return int(wall_clock.timestamp() * 1000)


def stable_event_id(attrs: dict[str, Any], address: Any, when: datetime | None) -> str:
    incident = first_present(attrs, ["Incident", "incident", "CaseRef", "caseRef"])
    if incident:
        local_date = when.strftime("%Y%m%d") if when else "unknown-date"
        return f"incident-{local_date}-{incident}"
    seed = "|".join([
        str(address or "").strip().upper(),
        when.isoformat() if when else "",
        str(attrs.get("Comments") or "").strip(),
    ])
    if seed.strip("|"):
        return "event-" + hashlib.sha1(seed.encode("utf-8")).hexdigest()[:20]
    object_id = first_present(attrs, ["OBJECTID", "ESRI_OID", "ObjectId", "objectid", "FID"])
    return f"oid-{object_id}" if object_id is not None else "event-unknown"


def normalize_feature(feature: dict[str, Any], source_layer: int) -> dict[str, Any]:
    attrs = feature.get("attributes") or {}
    lat, lon = get_latlon(feature.get("geometry") or {})
    address = first_present(attrs, ["Address", "address", "Location", "location", "Street", "Block"])
    when = event_datetime(attrs)
    title = first_present(attrs, ["CommonName", "Title", "TypeText", "Type", "Description", "Address"])
    raw_time_create = first_present(attrs, ["TimeCreate", "timecreate"])
    raw_time_create_utc = first_present(attrs, ["TimeCreateUTC", "timecreateutc"])
    return {
        "event_id": stable_event_id(attrs, address, when),
        "incident": first_present(attrs, ["Incident", "incident", "CaseRef"]),
        "object_id": first_present(attrs, ["OBJECTID", "ESRI_OID", "ObjectId", "objectid", "FID"]),
        "title": title,
        "address": address,
        "time_create": (
            raw_time_create
            if raw_time_create is not None
            else (local_wall_clock_epoch_ms(when) if when else None)
        ),
        "time_create_utc": (
            raw_time_create_utc
            if raw_time_create_utc is not None
            else (int(when.astimezone(timezone.utc).timestamp() * 1000) if when else None)
        ),
        "event_time_local": when.isoformat() if when else None,
        "lat": lat,
        "lon": lon,
        "attributes": attrs,
        "source_layer": source_layer,
    }


def deduplicate_reports(reports: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collapse repeated rows from the City's all-time database view."""
    by_id: dict[str, dict[str, Any]] = {}
    for report in reports:
        event_id = report["event_id"]
        existing = by_id.get(event_id)
        if existing is None:
            by_id[event_id] = report
            continue
        existing_score = sum(
            value not in (None, "") for value in existing.get("attributes", {}).values()
        )
        report_score = sum(value not in (None, "") for value in report.get("attributes", {}).values())
        if report_score > existing_score:
            by_id[event_id] = report
    return list(by_id.values())


def load_json(path: Path, default: dict[str, Any]) -> dict[str, Any]:
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return default


def historic_sync_due(run_time: datetime) -> bool:
    state = load_json(HISTORIC_STATE_PATH, {})
    if state.get("service_url") != SERVICE_URL or state.get("layer_id") != HISTORIC_LAYER_ID:
        return True
    raw = state.get("last_success_utc")
    if not raw:
        return True
    try:
        previous = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return True
    return (run_time - previous).total_seconds() >= HISTORIC_SYNC_INTERVAL_SECONDS


def correct_legacy_metadata(event: dict[str, Any]) -> dict[str, Any]:
    """Discard unsupported legacy interpretations while preserving the original report."""
    if "sources" in event:
        return event
    sources = {}
    if event.get("source_layer") in (LIVE_LAYER_ID, RECENT_LAYER_ID, HISTORIC_LAYER_ID):
        sources[str(event["source_layer"])] = {}
    original = {key: value for key, value in event.items()
                if key not in {"first_seen_utc", "last_seen_utc", "observations", "active"}}
    return {**original, "sources": sources, "live_observation_count": 0, "live_absent_by_utc": None}


def capture_time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def record_capture(event: dict[str, Any], layer: int, captured_at: str) -> None:
    source = event["sources"].setdefault(str(layer), {})
    first = source.get("first_capture_utc")
    if not first or capture_time(captured_at) < capture_time(first):
        source["first_capture_utc"] = captured_at
    # Reconciliation proves a historical capture; repeating it adds no live evidence.
    if layer != LIVE_LAYER_ID:
        return
    last = source.get("last_capture_utc")
    if not last or capture_time(captured_at) > capture_time(last):
        source["last_capture_utc"] = captured_at
        event["live_observation_count"] += 1
        if event["live_absent_by_utc"] and capture_time(captured_at) >= capture_time(event["live_absent_by_utc"]):
            event["live_absent_by_utc"] = None


def live_present(event: dict[str, Any]) -> bool:
    return bool(event.get("sources", {}).get("1", {}).get("last_capture_utc")
                and not event.get("live_absent_by_utc"))


def write_catalog(path: Path, catalog: dict[str, Any], run_iso: str) -> None:
    catalog["last_archive_run_utc"] = run_iso
    catalog["event_count"] = len(catalog["events"])
    catalog["active_count"] = sum(live_present(event) for event in catalog["events"])
    path.write_text(json.dumps(catalog, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def merge_catalog_event(
    report: dict[str, Any],
    *,
    run_iso: str,
    fallback_date: str,
) -> tuple[str, bool]:
    when = parse_local_datetime(report.get("event_time_local"))
    event_date = when.date().isoformat() if when else fallback_date
    events_path = EVENTS_DIR / f"{event_date}.json"
    catalog = load_json(events_path, {
        "date": event_date,
        "timezone": "America/Chicago",
        "events": [],
    })
    events_by_id = {event["event_id"]: event for event in catalog["events"]}
    event_id = report["event_id"]
    existing = events_by_id.get(event_id)
    if existing is None and report.get("incident"):
        existing = next(
            (event for event in events_by_id.values() if event.get("incident") == report.get("incident")),
            None,
        )
        if existing:
            event_id = existing["event_id"]

    event = correct_legacy_metadata(existing if existing else report)
    # Keep the incoming report payload; source membership is tracked independently.
    event = {**event, **report, "event_id": event_id}
    event["sources"] = {layer: dict(evidence) for layer, evidence in event["sources"].items()}
    record_capture(event, report["source_layer"], run_iso)
    if event == existing:
        return event_date, False
    events_by_id[event_id] = event
    catalog["events"] = sorted(
        events_by_id.values(), key=lambda item: item.get("time_create_utc") or 0, reverse=True
    )
    write_catalog(events_path, catalog, run_iso)
    return event_date, True


def record_live_absences(
    live_reports: list[dict[str, Any]] | None, captured_at: str
) -> set[str]:
    """Only a completed live query can establish absence of an earlier live report."""
    if live_reports is None:
        return set()
    ids = {report["event_id"] for report in live_reports}
    incidents = {(report.get("event_time_local") or "")[:10] + ":" + str(report["incident"])
                 for report in live_reports if report.get("incident")}
    changed = set()
    for path in EVENTS_DIR.glob("*.json"):
        catalog = load_json(path, {})
        for event in catalog.get("events", []):
            if not live_present(event) or capture_time(event["sources"]["1"]["last_capture_utc"]) >= capture_time(captured_at):
                continue
            if event["event_id"] in ids or f"{path.stem}:{event.get('incident')}" in incidents:
                continue
            event["live_absent_by_utc"] = captured_at
            changed.add(path.stem)
        if path.stem in changed:
            write_catalog(path, catalog, captured_at)
    return changed


def rebuild_index() -> None:
    dates: list[dict[str, Any]] = []
    for path in sorted(EVENTS_DIR.glob("*.json")):
        catalog = load_json(path, {})
        count = int(catalog.get("event_count") or 0)
        if count:
            dates.append({
                "date": catalog.get("date") or path.stem,
                "event_count": count,
                "active_count": int(catalog.get("active_count") or 0),
            })
    payload = {
        "timezone": "America/Chicago",
        "generated_utc": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "dates": dates,
    }
    if load_json(INDEX_PATH, {}).get("dates") == dates:
        return
    INDEX_PATH.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def poll(layer_id: int) -> tuple[list[dict[str, Any]] | None, str | None]:
    try:
        features = fetch_layer(layer_id)
        observed_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        return deduplicate_reports([normalize_feature(feature, layer_id) for feature in features]), observed_at
    except Exception as exc:
        print(f"Layer {layer_id} unavailable: {exc}", file=sys.stderr)
        return None, None


def main() -> int:
    run_time = datetime.now(timezone.utc)
    run_iso = run_time.isoformat().replace("+00:00", "Z")
    local_date = run_time.astimezone(LOCAL_ZONE).date().isoformat()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    EVENTS_DIR.mkdir(parents=True, exist_ok=True)

    live_reports, live_at = poll(LIVE_LAYER_ID)
    recent_reports, recent_at = poll(RECENT_LAYER_ID)
    reports = sorted(recent_reports or [], key=lambda report: report.get("time_create_utc") or 0, reverse=True)
    snapshot = {
        "run_time_utc": run_iso,
        "local_date": local_date,
        "source_url": build_query_url(RECENT_LAYER_ID),
        "service_url": SERVICE_URL,
        "layer_id": RECENT_LAYER_ID,
        "feature_count": len(reports),
        "reports": reports,
        "recent_captured_at_utc": recent_at,
        "live_captured_at_utc": live_at,
        "live_source_url": build_query_url(LIVE_LAYER_ID),
        "live_reports": live_reports,
    }
    previous_snapshot = load_json(LATEST_PATH, {})
    previous_reports = previous_snapshot.get("reports")
    previous_run_raw = previous_snapshot.get("run_time_utc")
    try:
        previous_run = datetime.fromisoformat(str(previous_run_raw).replace("Z", "+00:00")) if previous_run_raw else None
    except ValueError:
        previous_run = None

    reports_changed = previous_reports != reports
    new_local_day = previous_snapshot.get("local_date") != local_date
    heartbeat_due = previous_run is None or (run_time - previous_run).total_seconds() >= HEARTBEAT_INTERVAL_SECONDS
    live_changed = previous_snapshot.get("live_reports") != live_reports
    recent_availability_changed = bool(previous_snapshot.get("recent_captured_at_utc")) != bool(recent_at)
    capture_snapshot = (live_at or recent_at) and (
        reports_changed or new_local_day or heartbeat_due or live_changed or live_reports
        or recent_availability_changed
    )
    if capture_snapshot:
        LATEST_PATH.write_text(json.dumps(snapshot, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        daily_snapshot_path = ARCHIVE_DIR / f"{local_date}.jsonl"
        with daily_snapshot_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(snapshot, sort_keys=True) + "\n")

    changed_dates: set[str] = set()
    for collected, observed_at in ((live_reports, live_at), (recent_reports, recent_at)):
        for report in collected or []:
            date_value, changed = merge_catalog_event(
                report, run_iso=observed_at, fallback_date=local_date
            )
            if changed:
                changed_dates.add(date_value)
    if live_at:
        changed_dates.update(record_live_absences(live_reports, live_at))

    historic_count = 0
    historic_at = None
    if historic_sync_due(run_time):
        historic_reports, historic_at = poll(HISTORIC_LAYER_ID)
        if historic_at:
            cutoff = run_time.astimezone(LOCAL_ZONE) - timedelta(days=HISTORIC_LOOKBACK_DAYS)
            for report in historic_reports:
                when = parse_local_datetime(report.get("event_time_local"))
                if when and when < cutoff:
                    continue
                date_value, changed = merge_catalog_event(
                    report, run_iso=historic_at, fallback_date=local_date
                )
                if changed:
                    changed_dates.add(date_value)
                historic_count += 1
            HISTORIC_STATE_PATH.write_text(json.dumps({
                "last_success_utc": historic_at,
                "service_url": SERVICE_URL,
                "layer_id": HISTORIC_LAYER_ID,
                "records_considered": historic_count,
                "lookback_days": HISTORIC_LOOKBACK_DAYS,
            }, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    rebuild_index()
    snapshot_status = "captured" if capture_snapshot else "unchanged; raw snapshot skipped"
    print(f"Live 21F records: {len(live_reports) if live_reports is not None else 'unavailable'}")
    print(f"Recent 24-hour records: {len(recent_reports) if recent_reports is not None else 'unavailable'}; raw snapshot {snapshot_status}")
    if historic_count:
        print(f"Historic sync considered {historic_count} recent records")
    print(f"Event catalogs changed for {len(changed_dates)} date(s)")
    return 0 if live_at or recent_at or historic_at else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"Archive failed: {exc}", file=sys.stderr)
        raise
