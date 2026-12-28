import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import archive_flood_reports as archive


class ArchiveFloodReportsTests(unittest.TestCase):
    def test_rainwater_source_and_layers(self):
        self.assertIn("/Rainwater/Flooding/MapServer", archive.SERVICE_URL)
        self.assertEqual((archive.LIVE_LAYER_ID, archive.RECENT_LAYER_ID, archive.HISTORIC_LAYER_ID), (1, 2, 3))

    def test_timecreate_preserves_new_orleans_wall_clock(self):
        shaped_epoch = int(datetime(2026, 9, 4, 9, 35, 3, tzinfo=timezone.utc).timestamp() * 1000)
        parsed = archive.event_datetime({"TimeCreate": shaped_epoch})
        self.assertEqual(parsed.isoformat(), "2026-09-04T09:35:03-05:00")

    def test_timecreateutc_is_converted_from_true_utc(self):
        utc_epoch = int(datetime(2026, 9, 4, 14, 35, 3, tzinfo=timezone.utc).timestamp() * 1000)
        parsed = archive.event_datetime({"TimeCreateUTC": utc_epoch})
        self.assertEqual(parsed.isoformat(), "2026-09-04T09:35:03-05:00")

    def test_history_row_derives_true_utc_without_shifting_local_clock(self):
        shaped_epoch = int(datetime(2026, 9, 4, 9, 35, 3, tzinfo=timezone.utc).timestamp() * 1000)
        report = archive.normalize_feature(
            {
                "attributes": {"Incident": "003630", "TimeCreate": shaped_epoch},
                "geometry": {"x": -90.08, "y": 29.97},
            },
            archive.HISTORIC_LAYER_ID,
        )
        expected_utc = int(datetime(2026, 9, 4, 14, 35, 3, tzinfo=timezone.utc).timestamp() * 1000)
        self.assertEqual(report["time_create"], shaped_epoch)
        self.assertEqual(report["time_create_utc"], expected_utc)

    def test_date_qualified_incident_id_avoids_cross_year_collision(self):
        attrs = {"Incident": "003630"}
        first = archive.stable_event_id(attrs, None, datetime(2025, 9, 4, tzinfo=archive.LOCAL_ZONE))
        second = archive.stable_event_id(attrs, None, datetime(2026, 9, 4, tzinfo=archive.LOCAL_ZONE))
        self.assertNotEqual(first, second)
        self.assertEqual(second, "incident-20260904-003630")

    def test_historic_sync_runs_when_source_changes(self):
        original = archive.HISTORIC_STATE_PATH
        try:
            archive.HISTORIC_STATE_PATH = Path("does-not-exist.json")
            self.assertTrue(archive.historic_sync_due(datetime.now(timezone.utc)))
        finally:
            archive.HISTORIC_STATE_PATH = original


class CaptureEvidenceTests(unittest.TestCase):
    reported = "2026-12-22T21:57:20-06:00"
    first_live = "2026-12-23T04:00:00Z"
    second_live = "2026-12-23T04:10:00Z"
    absence = "2026-12-23T04:20:00Z"
    historic = "2026-12-23T15:04:19Z"

    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        data = Path(root.name)
        paths = patch.multiple(
            archive, OUT_DIR=data, EVENTS_DIR=data / "events", ARCHIVE_DIR=data / "archive",
            LATEST_PATH=data / "latest.json", INDEX_PATH=data / "index.json",
            HISTORIC_STATE_PATH=data / "sync.json",
        )
        paths.start()
        self.addCleanup(paths.stop)
        archive.EVENTS_DIR.mkdir()

    def report(self, layer):
        return archive.normalize_feature({
            "attributes": {"Incident": "012345", "TimeCreate": 1797976640000, "Address": "GENTILLY BLVD / PARIS AV"},
            "geometry": {"x": -90.08, "y": 29.97},
        }, layer)

    def merge(self, layer, captured):
        return archive.merge_catalog_event(self.report(layer), run_iso=captured, fallback_date="2026-12-23")[1]

    def event(self):
        return json.loads((archive.EVENTS_DIR / "2026-12-22.json").read_text())["events"][0]

    def test_historical_query_preserves_capture_separately_from_incident_time(self):
        self.assertTrue(self.merge(3, self.historic))
        event = self.event()
        self.assertEqual(event["event_time_local"], self.report(3)["event_time_local"])
        self.assertEqual(event["sources"], {"3": {"first_capture_utc": self.historic}})
        self.assertEqual(event["live_observation_count"], 0)
        self.assertIsNone(event["live_absent_by_utc"])
        self.assertNotIn("first_seen_utc", event)
        self.assertNotIn("last_seen_utc", event)

    def test_multiple_layers_keep_actual_live_times_and_independent_source_evidence(self):
        self.merge(1, self.first_live)
        self.merge(2, self.second_live)
        self.merge(1, self.second_live)
        self.merge(3, self.historic)
        event = self.event()
        self.assertEqual(set(event["sources"]), {"1", "2", "3"})
        self.assertEqual(event["sources"]["1"], {
            "first_capture_utc": self.first_live, "last_capture_utc": self.second_live,
        })
        self.assertEqual(event["sources"]["2"]["first_capture_utc"], self.second_live)
        self.assertEqual(event["live_observation_count"], 2)
        self.assertTrue(archive.live_present(event))

    def test_duplicate_reconciliation_and_duplicate_live_timestamp_do_not_add_observations(self):
        self.merge(1, self.first_live)
        self.assertFalse(self.merge(1, self.first_live))
        self.merge(3, self.historic)
        self.assertFalse(self.merge(3, "2026-12-24T15:00:00Z"))
        self.assertEqual(self.event()["live_observation_count"], 1)

    def test_failure_is_not_disappearance_and_reappearance_preserves_first_capture(self):
        self.merge(1, self.first_live)
        with patch.object(archive, "fetch_layer", side_effect=OSError("live feed unavailable")):
            live, _ = archive.poll(archive.LIVE_LAYER_ID)
        self.assertIsNone(live)
        self.assertEqual(archive.record_live_absences(live, self.second_live), set())
        self.assertIsNone(self.event()["live_absent_by_utc"])
        self.assertEqual(archive.record_live_absences([], self.first_live), set())
        self.assertEqual(archive.record_live_absences([], self.absence), {"2026-12-22"})
        self.assertEqual(self.event()["live_absent_by_utc"], self.absence)
        self.assertEqual(self.event()["sources"]["1"]["last_capture_utc"], self.first_live)
        reappeared = "2026-12-23T04:30:00Z"
        self.merge(1, reappeared)
        self.assertIsNone(self.event()["live_absent_by_utc"])
        self.assertEqual(self.event()["sources"]["1"]["first_capture_utc"], self.first_live)

    def test_incomplete_live_response_cannot_support_absence(self):
        with patch.object(archive, "fetch_json", return_value={"exceededTransferLimit": True}):
            with self.assertRaises(ValueError):
                archive.fetch_layer(archive.LIVE_LAYER_ID)

    def test_legacy_placeholder_times_never_enter_live_capture_fields(self):
        legacy = {**self.report(3), "first_seen_utc": self.reported, "last_seen_utc": self.reported,
                  "observations": 7, "active": False}
        event = archive.correct_legacy_metadata(legacy)
        self.assertEqual(event["sources"], {"3": {}})
        self.assertEqual(event["attributes"], legacy["attributes"])
        self.assertEqual(event["live_observation_count"], 0)
        self.assertNotIn("first_seen_utc", event)


if __name__ == "__main__":
    unittest.main()
