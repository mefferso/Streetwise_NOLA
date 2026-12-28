import io
import json
import tempfile
import unittest
import urllib.error
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from scripts import archive_hyfi as hyfi

RAW = 1798461902000
NOW = datetime(2026, 12, 28, 19, tzinfo=timezone.utc)


def feature(site="abc", raw=RAW, water=-0.125, oid=1, **other):
    return {"attributes": {
        "site": site, "timestamp": raw, "water_level": water, "ESRI_OID": oid,
        "bed_height": -1.2, "sensor_height": 3.4, "site_status": "Installed", **other,
    }, "geometry": {"x": -90.1, "y": 30}}


def response(rows, exceeded=False):
    body = {"features": rows, "fields": [{"name": key} for key in ("site", "timestamp", "water_level")],
            "exceededTransferLimit": exceeded}
    result = io.BytesIO(json.dumps(body).encode())
    result.headers = {"Access-Control-Allow-Origin": hyfi.ORIGIN}
    return result


class HyfiArchiveTest(unittest.TestCase):
    def read(self, name):
        return [json.loads(line) for line in (self.directory / name).read_text().splitlines()]

    def setUp(self):
        staging = tempfile.TemporaryDirectory()
        self.addCleanup(staging.cleanup)
        self.directory = Path(staging.name) / "hyfi"

    def test_timestamps_preserve_raw_and_reject_wrong_types(self):
        self.assertEqual(hyfi.timestamp(RAW).isoformat(), "2026-12-28T12:45:02+00:00")
        for invalid in (None, "1798461902000", RAW / 1000, True, RAW + .5):
            self.assertIsNone(hyfi.timestamp(invalid))

    def test_archives_units_original_values_and_quality(self):
        rows = [feature(data_quality="provisional"), feature("def", water=None), feature("ghi", water="invalid")]
        self.assertEqual(hyfi.archive(rows, NOW, self.directory), (3, 0))
        capture, = self.read("2026-12-28.jsonl")
        self.assertEqual(capture["observations"], rows)
        self.assertEqual(capture["units"], {"water_level": None, "bed_height": None, "sensor_height": None})
        self.assertEqual(capture["captured_at_utc"], "2026-12-28T19:00:00+00:00")

    def test_keeps_first_value_per_site_and_raw_timestamp(self):
        self.assertEqual(hyfi.archive([feature(), feature("def")], NOW, self.directory), (2, 0))
        path = self.directory / "2026-12-28.jsonl"
        before = path.read_bytes()
        self.assertEqual(hyfi.archive([feature(oid=99), feature("def", water=1)], NOW, self.directory), (0, 1))
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(hyfi.archive([feature(raw=RAW + 900000)], NOW, self.directory), (1, 0))
        self.assertEqual(len(self.read(path.name)), 2)

    def test_undated_rows_are_preserved_and_deduplicated(self):
        self.assertEqual(hyfi.archive([feature(raw=None), feature("def", raw="invalid")], NOW, self.directory), (2, 0))
        self.assertEqual(hyfi.archive([feature(raw=None, oid=51)], NOW, self.directory), (0, 0))
        self.assertEqual(len(self.read("undated.jsonl")[0]["observations"]), 2)

    def test_index_identifies_capture_day_without_moving_the_original_observation(self):
        captured = datetime(2026, 12, 29, 2, tzinfo=timezone.utc)
        self.assertEqual(hyfi.archive([feature()], captured, self.directory), (1, 0))
        target = self.directory / "index.json"
        entry = json.loads(target.read_text())["2026-12-28"]
        self.assertEqual(entry["capture_days"], ["2026-12-28"])
        self.assertEqual(entry["sites"], {"abc": "2026-12-29T02:00:00+00:00"})
        before = target.read_bytes()
        self.assertEqual(hyfi.archive([feature()], captured, self.directory), (0, 0))
        self.assertEqual(target.read_bytes(), before)

    def test_fetches_all_pages_and_validates_ordinal(self):
        calls = []

        def open_url(request, timeout):
            calls.append(request.full_url)
            return response([feature()], True) if len(calls) == 1 else response([feature("def", oid=5)])

        rows, cors = hyfi.fetch_snapshot(open_url)
        self.assertEqual([row["attributes"]["site"] for row in rows], ["abc", "def"])
        self.assertIn("resultOffset=1", calls[1])
        self.assertTrue(cors)
        with self.assertRaisesRegex(ValueError, "repeated object IDs"):
            hyfi.fetch_snapshot(lambda *a, **k: response([feature()], True))

    def test_http_or_arcgis_error_does_not_create_archive(self):
        def offline(*args, **kwargs):
            raise urllib.error.HTTPError(hyfi.URL, 503, "Unavailable", None, None)

        with self.assertRaises(urllib.error.HTTPError):
            hyfi.fetch_snapshot(offline)
        invalid = {"error": {"code": 500}}
        with self.assertRaises(ValueError):
            hyfi.features(invalid)
        with patch.object(hyfi, "fetch_snapshot", side_effect=OSError("connection failed")), \
                patch("sys.argv", ["archive_hyfi", "--directory", str(self.directory)]):
            with self.assertRaises(OSError):
                hyfi.main()
        self.assertFalse(self.directory.exists())

    def test_rejects_empty_or_changed_schema(self):
        with self.assertRaisesRegex(ValueError, "no sensor records"):
            hyfi.fetch_snapshot(lambda *a, **k: response([]))
        with self.assertRaisesRegex(ValueError, "missing expected fields"):
            hyfi.features({"features": [feature()], "fields": []})
