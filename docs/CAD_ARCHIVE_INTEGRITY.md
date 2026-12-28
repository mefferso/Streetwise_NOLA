# CAD archive evidence

A CAD incident's **reported time** comes from the City's event fields. Archive capture times describe when the collector obtained a report. A report may have evidence from the live 21F layer (1), the rolling 24-hour layer (2), the historical layer (3), or multiple layers. The catalog's legacy `source_layer` can identify the last payload. The `sources` object records evidence for each known layer independently. An empty source entry means the layer is known and the capture time is unknown.

- `first_capture_utc` is the earliest verified capture for that layer. Live evidence also includes `last_capture_utc` and a count of distinct live polls in `live_observation_count`. Layers 2 and 3 do not increment that count.
- `live_absent_by_utc` is the first documented subsequent successful live poll in which the incident was absent since its last live capture. Failed or incomplete queries leave that field alone. A later live capture resets the current absence marker. The raw snapshots retain the observed transitions. Absence establishes neither the time water receded nor the duration of flooding.
- The archive preserves incident attributes. Derived legacy timestamps and counts that lacked capture evidence were removed. Raw snapshots in `data/archive` and original source exports remain available. Older snapshots typically record poll start; new captures record successful query completion.

## December 22, 2026

All 20 reports are present in the historical layer reconciliation on December 23 at **09:04:19 CST**. The [original commit](https://github.com/mefferso/Streetwise_NOLA/commit/e4e61ecc9830be38274ccd1344f207dd9b80b437) contains the matching catalog and reconciliation run metadata. The December 22 and 23 retained 24-hour snapshots are empty, and no retained live snapshot confirms those events. The archive shows each report's reported time and historical capture, with live times and flood duration unknown. The retained evidence cannot rule out a live appearance between polls.

The repair also recovered earlier live captures from retained, unfiltered Streetwise layer 1 snapshots. It checked historic capture times against committed source-specific sync records and matching catalog changes. Unsupported timestamps remain unknown. To reproduce against the original catalogs, start from the pre-repair data at `89a2297` with full Git history, then run `python scripts/repair_cad_archive.py --ref 89a2297` using the repair script.
