#!/usr/bin/env python3
"""Repair legacy catalog metadata from retained snapshots and committed sync evidence."""
import argparse
import json
import subprocess
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import archive_flood_reports as cad

OLD_LIVE = cad.SERVICE_URL.replace("Rainwater/Flooding", "Streetwise/Streetwise_Live")


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def version(ref, path):
    try:
        return json.loads(subprocess.check_output(["git", "show", f"{ref}:{path}"], stderr=subprocess.DEVNULL))
    except subprocess.CalledProcessError:
        return {}


def match_key(day, event):
    incident = event.get("incident") or (event.get("attributes") or {}).get("Incident")
    return day, incident or event.get("event_id")


def snapshots():
    for path in cad.ARCHIVE_DIR.glob("*.jsonl"):
        for line in path.read_text().splitlines():
            row = json.loads(line)
            layer = row.get("layer_id")
            source = row.get("service_url") or row.get("source_url", "").split(f"/{layer}/query")[0]
            reports = row.get("reports")
            if not isinstance(reports, list) or row.get("feature_count") != len(reports):
                continue
            full = parse_qs(urlsplit(row.get("source_url", "")).query).get("where") == ["1=1"]
            if layer == 1 and source in (OLD_LIVE, cad.SERVICE_URL) and full:
                yield row["run_time_utc"], 1, reports, source
            elif layer == 2 and source == cad.SERVICE_URL and full and row.get("recent_captured_at_utc", True):
                yield row.get("recent_captured_at_utc", row["run_time_utc"]), 2, reports, source
            if row.get("live_captured_at_utc") and isinstance(row.get("live_reports"), list):
                yield row["live_captured_at_utc"], 1, row["live_reports"], source
    # This is the explicitly labeled current layer capture, not the filtered 30-day export.
    snapshot = cad.load_json(cad.OUT_DIR / "backfill/current_layer_snapshot.json", {})
    if snapshot.get("layer_id") == 1 and snapshot.get("service_url") == OLD_LIVE:
        reports = snapshot.get("reports")
        if isinstance(reports, list) and len(reports) == snapshot.get("feature_count"):
            yield snapshot["run_time_utc"], 1, reports, OLD_LIVE


def committed_history(ref, events):
    """Corroborate layer 3 captures with a matching sync record and incremented row."""
    evidence_paths = (cad.HISTORIC_STATE_PATH, cad.OUT_DIR / "backfill_summary.json")
    revisions = git("log", "--first-parent", "--reverse", "--format=%H", ref, "--",
                    *map(str, evidence_paths))
    for revision in revisions.splitlines():
        changed = git("diff-tree", "--no-commit-id", "--name-only", "-r", revision).splitlines()
        captures = set()
        for path in evidence_paths:
            if str(path) not in changed:
                continue
            evidence = version(revision, path)
            layer = evidence.get("layer_id", evidence.get("source_layer"))
            captured = evidence.get("last_success_utc", evidence.get("run_time_utc"))
            if layer == 3 and captured and evidence.get("service_url") == cad.SERVICE_URL:
                captures.add(captured)
        if not captures:
            continue
        for name in changed:
            path = Path(name)
            if path.parent != cad.EVENTS_DIR:
                continue
            catalog = version(revision, path)
            captured = catalog.get("last_archive_run_utc")
            if captured not in captures:
                continue
            before = {
                match_key(path.stem, item): item.get("observations", 0)
                for item in version(revision + "^", path).get("events", [])
            }
            for item in catalog.get("events", []):
                key = match_key(path.stem, item)
                if (key in events and item.get("source_layer") == 3
                        and item.get("observations", 0) > before.get(key, 0)):
                    cad.record_capture(events[key], 3, captured)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ref", required=True, help="Git revision containing the legacy archive")
    args = parser.parse_args()
    catalogs = {path: json.loads(path.read_text()) for path in cad.EVENTS_DIR.glob("*.json")}
    events = {}
    for path, catalog in catalogs.items():
        for i, event in enumerate(catalog["events"]):
            event = cad.correct_legacy_metadata(event)
            catalog["events"][i] = event
            events[match_key(path.stem, event)] = event

    # Track evidence by captured time and never infer absence across different live services.
    captured_live = {}
    for captured, layer, reports, source in sorted(snapshots(), key=lambda row: cad.capture_time(row[0])):
        seen = set()
        for report in reports:
            when = cad.event_datetime(report.get("attributes") or {})
            if when is None:
                when = cad.parse_local_datetime(report.get("event_time_local") or report.get("time_create"))
            if when is None:
                continue
            key = match_key(when.date().isoformat(), report)
            if key in events:
                cad.record_capture(events[key], layer, captured)
                seen.add(key)
        if layer == 1:
            previous = captured_live.get(source, set())
            for key in previous - seen:
                event = events[key]
                last = event["sources"]["1"]["last_capture_utc"]
                if cad.live_present(event) and cad.capture_time(last) < cad.capture_time(captured):
                    event["live_absent_by_utc"] = captured
            captured_live[source] = seen

    committed_history(args.ref, events)
    for path, catalog in catalogs.items():
        catalog["active_count"] = sum(cad.live_present(event) for event in catalog["events"])
        path.write_text(json.dumps(catalog, indent=2, sort_keys=True) + "\n")
    cad.rebuild_index()
    print(f"Repaired {len(events)} existing CAD event rows in {len(catalogs)} catalogs")


if __name__ == "__main__":
    main()
