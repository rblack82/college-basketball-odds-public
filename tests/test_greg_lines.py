import csv
import datetime
import io
import json
import pathlib
import tempfile
import unittest
from zoneinfo import ZoneInfo
from scripts.collect_greg_lines import board, collect, pairs, stale_reason, validate, minimum_entries


def sheet(prefix, typo=False, line_change=False, count=64):
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["Rotation #", "Team", "Greg's Line"])
    for i in range(count):
        name = f"{prefix} Team {i}"
        if typo and i == 18:
            name = f"{prefix} Teeam {i}"
        line = (-3.5 if i % 2 else 142.5) + (0.5 if line_change and i == 4 else 0)
        w.writerow([851+i, name, line])
    return out.getvalue().encode()


class GregLinesTest(unittest.TestCase):
    def setUp(self):
        self.old = sheet("Old")
        self.today = sheet("New", line_change=True)
        self.now = datetime.datetime(2026, 12, 19, 8, 45, tzinfo=ZoneInfo("America/Chicago"))
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        prior = self.root / "2026-12-18" / "lines.csv"
        prior.parent.mkdir()
        prior.write_bytes(self.old)
        self.output = self.root / "2026-12-19" / "lines.csv"
        self.output.parent.mkdir()

    def test_name_typo_cannot_bypass_identical_numeric_board(self):
        stale = sheet("Old", typo=True)
        self.assertEqual(stale_reason(board(stale), board(self.old)), "same rotation numbers and line values")
        with self.assertRaisesRegex(ValueError, "Stale board"):
            validate(stale, [("2026-12-18", board(self.old))])

    def test_line_change_and_typo_cannot_bypass_near_identical_matchups(self):
        stale = sheet("Old", typo=True, line_change=True)
        self.assertIn("overlap", stale_reason(board(stale), board(self.old)))
        self.assertEqual(len(pairs(board(stale))), 32)

    def test_stale_existing_file_is_replaced_by_correct_board(self):
        self.output.write_bytes(sheet("Old", typo=True))
        collect(self.root, self.now, "workflow_dispatch", lambda: self.today)
        self.assertEqual(self.output.read_bytes(), self.today)

    def test_stale_existing_and_stale_source_leaves_pending_then_retries(self):
        stale = sheet("Old", typo=True)
        self.output.write_bytes(stale)
        collect(self.root, self.now, "workflow_dispatch", lambda: stale)
        self.assertFalse(self.output.exists())
        collect(self.root, self.now, "schedule", lambda: self.today)
        self.assertEqual(self.output.read_bytes(), self.today)

    def test_valid_board_is_not_overwritten_by_stale_source(self):
        self.output.write_bytes(self.today)
        collect(self.root, self.now, "workflow_dispatch", lambda: self.old)
        self.assertEqual(self.output.read_bytes(), self.today)
        collect(self.root, self.now, "schedule", lambda: self.fail("should skip network"))
        self.assertEqual(self.output.read_bytes(), self.today)

    def test_invalid_existing_and_fetch_failure_does_not_retain_stale(self):
        self.output.write_bytes(self.old)
        def unavailable():
            raise OSError("network unavailable")
        collect(self.root, self.now, "workflow_dispatch", unavailable)
        self.assertFalse(self.output.exists())

    def test_small_or_invalid_download_is_rejected(self):
        for invalid in (b"not csv", b"Rotation #,Team,Greg's Line\n851,A,-2\n"):
            with self.assertRaises(ValueError):
                validate(invalid, [])

    def test_short_slate_uses_priced_games_and_preserves_stale_guard(self):
        root = self.root / "greg-lines"
        root.mkdir()
        snapshot_dir = self.root / "snapshots" / "2026-12-19"
        snapshot_dir.mkdir(parents=True)
        priced = {"name": "moneyline", "period_id": 0, "participants": [
            {"lines": [{"prices": {"19": {"price": -110}}}]}]}
        games = [{"event_id": str(i), "event_date": "2026-12-19T20:00:00Z",
                  "markets": [priced]} for i in range(9)]
        games.extend([
            {"event_id": "unpriced", "event_date": "2026-12-19T20:00:00Z", "markets": []},
            {"event_id": "yesterday", "event_date": "2026-12-19T01:00:00Z", "markets": [priced]},
            {"event_id": "cancelled", "event_date": "2026-12-19T20:00:00Z",
             "score": {"event_status": "STATUS_CANCELED"}, "markets": [priced]},
            games[0]
        ])
        (snapshot_dir / "latest.json").write_text(json.dumps({"results": [{"response": {"events": games}}]}))
        minimum = minimum_entries(root, "2026-12-19")
        self.assertEqual(minimum, 18)
        small = sheet("New", count=18)
        self.assertEqual(len(validate(small, [], minimum)), 18)
        with self.assertRaises(ValueError):
            validate(sheet("New", count=16), [], minimum)
        with self.assertRaisesRegex(ValueError, "Stale board"):
            validate(small, [("2026-12-18", board(small))], minimum)
        collect(root, self.now, "workflow_dispatch", lambda: small)
        self.assertEqual((root / "2026-12-19" / "lines.csv").read_bytes(), small)


    def test_advance_published_slate_requires_matchup_date_confirmation(self):
        root = self.root / "greg-lines"
        root.mkdir()
        prior_path = root / "2026-12-18" / "lines.csv"
        prior_path.parent.mkdir()
        prior_path.write_bytes(self.old)
        teams = [f"Old Team {i}" for i in range(64)]

        def snapshot(day, matchups):
            path = root.parent / "snapshots" / day / "latest.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            games = [{"event_id": str(i), "event_date": event_date,
                      "teams": [{"name": away}, {"name": home}]}
                     for i, (away, home, event_date) in enumerate(matchups)]
            path.write_text(json.dumps({"target_central_date": day,
                "results": [{"response": {"events": games}}]}))

        schedule = [(teams[i], teams[i+1], "2026-12-19T20:00:00Z")
                    for i in range(0, len(teams), 2)]
        snapshot("2026-12-19", schedule)
        snapshot("2026-12-18", schedule)  # advance slate, no games on the 18th
        collect(root, self.now, "workflow_dispatch", lambda: self.old)
        output = root / "2026-12-19" / "lines.csv"
        self.assertEqual(output.read_bytes(), self.old)

        # A matchup actually scheduled on the earlier day must not bypass protection.
        output.unlink()
        snapshot("2026-12-18", [(teams[0], teams[1], "2026-12-18T20:00:00Z")])
        collect(root, self.now, "workflow_dispatch", lambda: self.old)
        self.assertFalse(output.exists())

        # Missing prior schedule or incomplete current matchup coverage fails closed.
        (root.parent / "snapshots" / "2026-12-18" / "latest.json").unlink()
        collect(root, self.now, "workflow_dispatch", lambda: self.old)
        self.assertFalse(output.exists())
        snapshot("2026-12-18", schedule)
        snapshot("2026-12-19", schedule[:-1])
        collect(root, self.now, "workflow_dispatch", lambda: self.old)
        self.assertFalse(output.exists())
