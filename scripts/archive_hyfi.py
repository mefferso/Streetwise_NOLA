#!/usr/bin/env python3
"""Preserve published Hyfi snapshots, keyed by site and the original timestamp."""
import argparse
import hashlib
import json
import tempfile
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

URL = "https://eocgis.nola.gov/server/rest/services/HYFI/MapServer/0/query"
ORIGIN = "https://mefferso.github.io"
ROOT = Path("data/hyfi")
CENTRAL = ZoneInfo("America/Chicago")
UNITS = dict.fromkeys(("water_level", "bed_height", "sensor_height"))


def timestamp(value):
    """Read ArcGIS epoch milliseconds as encoded, preserving the raw wall clock."""
    if type(value) is int and 946684800000 <= value < 4102444800000:
        return datetime.fromtimestamp(value / 1000, timezone.utc)
    return None


def features(payload):
    if not isinstance(payload, dict) or "error" in payload:
        raise ValueError("Hyfi returned an ArcGIS error or an invalid response")
    rows = payload.get("features")
    if not isinstance(rows, list) or not rows:
        raise ValueError("Hyfi returned no sensor records")
    fields = {field.get("name") for field in payload.get("fields", []) if isinstance(field, dict)}
    if not {"site", "timestamp", "water_level"} <= fields:
        raise ValueError("Hyfi response is missing expected fields")
    for feature in rows:
        attrs = feature.get("attributes") if isinstance(feature, dict) else None
        if not isinstance(attrs, dict) or not isinstance(attrs.get("site"), str) or not attrs["site"].strip():
            raise ValueError("Hyfi feature is missing a site identifier")
    return rows


def fetch_snapshot(open_url=urllib.request.urlopen):
    """Request every page and fail before writing if the query is incomplete."""
    snapshot = []
    seen_oids = set()
    cors = True
    while True:
        params = urllib.parse.urlencode({
            "f": "json", "where": "1=1", "outFields": "*", "outSR": 4326,
            "returnGeometry": "true", "orderByFields": "ESRI_OID ASC",
            "resultOffset": len(snapshot), "resultRecordCount": 1000,
        })
        req = urllib.request.Request(f"{URL}?{params}", headers={
            "User-Agent": "DejaFlood-Hyfi/1.0", "Origin": ORIGIN,
        })
        with open_url(req, timeout=25) as response:
            payload = json.load(response)
            cors &= response.headers.get("Access-Control-Allow-Origin") in (ORIGIN, "*")
        page = features(payload)
        oids = {feature["attributes"].get("ESRI_OID") for feature in page}
        if None in oids or len(oids) != len(page) or oids & seen_oids:
            raise ValueError("Hyfi returned missing or repeated object IDs while paging")
        seen_oids.update(oids)
        snapshot.extend(page)
        if not payload.get("exceededTransferLimit"):
            return snapshot, cors


def content_key(feature):
    # ArcGIS generates object IDs from the current view; they can move between polls.
    attrs = {key: value for key, value in feature["attributes"].items() if key != "ESRI_OID"}
    return json.dumps({**feature, "attributes": attrs}, sort_keys=True, allow_nan=False)


def observation_key(feature):
    attrs = feature["attributes"]
    raw = attrs.get("timestamp")
    if timestamp(raw):
        return attrs["site"], raw
    # Preserve undated records without inventing a timestamp or multiplying identical rows.
    return attrs["site"], hashlib.sha256(content_key(feature).encode()).hexdigest()


def archive(snapshot, now, directory):
    partitions = defaultdict(list)
    for feature in snapshot:
        day = timestamp(feature["attributes"].get("timestamp"))
        partitions[day.date().isoformat() if day else "undated"].append(feature)

    pending = []
    added = conflicts = 0
    for day, observed in sorted(partitions.items()):
        path = directory / f"{day}.jsonl"
        previous = path.read_text() if path.exists() else ""
        known = {
            observation_key(feature): feature
            for line in previous.splitlines() for feature in json.loads(line)["observations"]
        }
        new = []
        for feature in observed:
            key = observation_key(feature)
            if key in known:
                conflicts += content_key(known[key]) != content_key(feature)
            else:
                known[key] = feature
                new.append(feature)
        if new:
            capture = {
                "captured_at_utc": now.isoformat(timespec="seconds"),
                "units": UNITS, "observations": new,
            }
            line = json.dumps(capture, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            pending.append((path, previous + line + "\n"))
            added += len(new)
    if pending:
        directory.mkdir(parents=True, exist_ok=True)
    for path, content in pending:
        write_atomic(path, content)
    if directory.exists():
        update_index(directory)
    return added, conflicts


def write_atomic(path, content):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as temp:
        temporary = Path(temp.name)
        try:
            temp.write(content)
            temp.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def update_index(directory, *, rebuild=False):
    """Index site membership and capture dates without rewriting observation files."""
    target = directory / "index.json"
    previous = json.loads(target.read_text()) if target.exists() else {}
    index = {}
    for path in sorted(directory.glob("*.jsonl")):
        size = path.stat().st_size
        cached = previous.get(path.stem, {})
        if not rebuild and cached.get("bytes") == size:
            index[path.stem] = cached
            continue
        sites = {}
        days = set()
        with path.open() as handle:
            for line in handle:
                capture = json.loads(line)
                stamp = datetime.fromisoformat(capture["captured_at_utc"].replace("Z", "+00:00"))
                days.add(stamp.astimezone(CENTRAL).date().isoformat())
                canonical = stamp.astimezone(timezone.utc).isoformat(timespec="seconds")
                for feature in capture["observations"]:
                    site = feature["attributes"]["site"]
                    sites[site] = min(sites.get(site, canonical), canonical)
        index[path.stem] = {"bytes": size, "capture_days": sorted(days), "sites": sites}
    if index != previous:
        write_atomic(target, json.dumps(index, sort_keys=True, separators=(",", ":")) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Check the live feed without writing files")
    parser.add_argument("--index-only", action="store_true", help="Index retained partitions without querying the feed")
    parser.add_argument("--directory", type=Path, default=ROOT)
    args = parser.parse_args()
    if args.index_only:
        update_index(args.directory, rebuild=True)
        return
    snapshot, cors = fetch_snapshot()
    counts = Counter(feature["attributes"]["site"] for feature in snapshot)
    statuses = Counter(feature["attributes"].get("site_status") for feature in snapshot)
    print(f"Hyfi returned {len(snapshot)} rows for {len(counts)} sites; City statuses: {dict(statuses)}")
    print(f"GitHub Pages origin allowed by City service: {cors}")
    if args.check:
        if not cors:
            raise SystemExit("Hyfi live requests require CORS support")
        return
    added, conflicts = archive(snapshot, datetime.now(timezone.utc), args.directory)
    print(f"Hyfi archived {added} new observations; {conflicts} changed rows shared a preserved key")


if __name__ == "__main__":
    main()
