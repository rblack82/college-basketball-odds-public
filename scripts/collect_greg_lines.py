#!/usr/bin/env python3
"""Collect Greg Peterson's daily board without publishing stale spreadsheets."""
import csv
import datetime
import io
import json
import os
import pathlib
import re
import unicodedata
import urllib.request
from decimal import Decimal, InvalidOperation
from zoneinfo import ZoneInfo

URL = (
    "https://docs.google.com/spreadsheets/d/"
    "1WcpH4nYnwXRLEWz8VCgVsVkzu2Y4-wueb1zGZf1KOlM/export?format=csv"
)
ROOT = pathlib.Path("greg-lines")
MIN_ENTRIES = 20


def team_key(name):
    normalized = unicodedata.normalize("NFKD", name).lower()
    return re.sub(r"[^a-z0-9]", "", normalized)


def board(data):
    """Parse groups of Rotation #, Team, Greg's Line into a rotation map."""
    rows = list(csv.reader(io.StringIO(data.decode("utf-8-sig"))))
    if not rows or not any("Greg's Line" in cell for cell in rows[0]):
        raise ValueError("Invalid spreadsheet header")
    entries = {}
    for row in rows[1:]:
        for start in range(0, len(row)-2, 3):
            rotation, team, value = (v.strip() for v in row[start:start+3])
            if not re.fullmatch(r"\d{3,6}", rotation) or not team_key(team):
                continue
            try:
                line = Decimal(value)
            except InvalidOperation:
                continue
            if not line.is_finite():
                continue
            key = int(rotation)
            entry = (team_key(team), line)
            if key in entries and entries[key] != entry:
                raise ValueError(f"Conflicting rotation {key}")
            entries[key] = entry
    return entries


def pairs(entries):
    # Basketball rotation numbers are paired odd/even; court order is irrelevant.
    return {
        tuple(sorted((entry[0], entries[rotation+1][0])))
        for rotation, entry in entries.items()
        if rotation % 2 == 1 and rotation+1 in entries
    }


def stale_reason(candidate, previous):
    """Reject an identical line board or an essentially unchanged prior slate."""
    if not previous:
        return None
    numeric = lambda b: {(r, line) for r, (_, line) in b.items()}
    if candidate and numeric(candidate) == numeric(previous):
        return "same rotation numbers and line values"
    a, b = pairs(candidate), pairs(previous)
    shared = len(a & b)
    # Near-duplicate slates remain stale even if a team spelling or line changes.
    if a and b and (a == b or (shared >= 4 and shared / min(len(a), len(b)) >= 0.85)):
        return f"prior matchup slate overlap ({shared}/{min(len(a), len(b))})"
    return None


def history(root, today):
    paths = sorted(
        p for p in root.glob("*/lines.csv")
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", p.parent.name) and p.parent.name < today
    )
    prior = []
    for path in paths[-3:]:
        try:
            entries = board(path.read_bytes())
        except (OSError, UnicodeError, ValueError) as exc:
            print(f"::warning::Cannot compare prior file {path}: {exc}")
            continue
        if entries:
            prior.append((path.parent.name, entries))
    return prior


def minimum_entries(root, today):
    """Allow genuinely small slates, using same-day DraftKings-priced games."""
    files = sorted((root.parent / "snapshots" / today).glob("*.json"))
    if not files:
        return MIN_ENTRIES
    try:
        snapshot = json.loads(files[-1].read_text(encoding="utf-8"))
        games = set()
        for result in snapshot.get("results", []):
            for game in result.get("response", {}).get("events", []):
                tip = datetime.datetime.fromisoformat(game["event_date"].replace("Z", "+00:00"))
                if tip.astimezone(ZoneInfo("America/Chicago")).date().isoformat() != today:
                    continue
                score = game.get("score") or {}
                if "CANCEL" in str(score.get("event_status", "")).upper():
                    continue
                if any(
                    market.get("period_id") == 0
                    and market.get("name") in ("moneyline", "handicap", "totals")
                    and any("19" in (line.get("prices") or {})
                            for participant in market.get("participants", [])
                            for line in participant.get("lines", []))
                    for market in game.get("markets", [])
                ):
                    games.add(game["event_id"])
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        print(f"::warning::Cannot determine daily slate size: {exc}")
        return MIN_ENTRIES
    return min(MIN_ENTRIES, 2 * len(games)) if games else MIN_ENTRIES



# Normalize common source abbreviations only for comparing scheduled matchups.
# Rotation numbers and the underlying CSV remain unchanged.
def schedule_team_key(name):
    key = team_key(name)
    aliases = {
        "cenarkansas": "centralarkansas",
        "centarkansas": "centralarkansas",
        "charlestonso": "charlestonsouthern",
        "missvalleyst": "mississippivalleystate",
        "msvalleyst": "mississippivalleystate",
        "tarletonst": "tarleton",
        "tarletonstate": "tarleton",
        "mississippi": "olemiss",
        "louisianamonroe": "ulmonroe",
    }
    key = aliases.get(key, key)
    if key.endswith("st") and len(key) > 2:
        key = key[:-2] + "state"
    return key


def schedule_pair(a, b):
    return tuple(sorted((schedule_team_key(a), schedule_team_key(b))))


def scheduled_pairs(root, day):
    """Read the dated odds snapshot; distinguish missing data from an empty slate."""
    files = sorted((root.parent / "snapshots" / day).glob("*.json"))
    if not files:
        return None
    try:
        snapshot = json.loads(files[-1].read_text(encoding="utf-8"))
        if snapshot.get("target_central_date", day) != day:
            return None
        results = snapshot["results"]
        if not results:
            return None
        matchups = set()
        for result in results:
            for game in result["response"]["events"]:
                tip = datetime.datetime.fromisoformat(game["event_date"].replace("Z", "+00:00"))
                if tip.astimezone(ZoneInfo("America/Chicago")).date().isoformat() != day:
                    continue
                score = game.get("score") or {}
                if "CANCEL" in str(score.get("event_status", "")).upper():
                    continue
                teams = game.get("teams") or []
                if len(teams) != 2 or not all(t.get("name") for t in teams):
                    return None
                matchups.add(schedule_pair(teams[0]["name"], teams[1]["name"]))
        return matchups
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None


def is_advance_board(entries, today_matchups, previous_matchups):
    """Allow a prior publication only if all pairs belong to today, none to its saved date."""
    if today_matchups is None or previous_matchups is None:
        return False
    matchups = {schedule_pair(*pair) for pair in pairs(entries)}
    return bool(matchups and matchups <= today_matchups and not matchups & previous_matchups)


def validate(data, prior, minimum=MIN_ENTRIES, root=None, today=None):
    entries = board(data)
    if len(entries) < minimum or len(pairs(entries)) < minimum // 2:
        raise ValueError(f"Only {len(entries)} valid rotation entries and {len(pairs(entries))} complete matchups; need {minimum} entries")
    for day, previous in prior:
        reason = stale_reason(entries, previous)
        if reason:
            if root is not None and today and is_advance_board(
                entries, scheduled_pairs(root, today), scheduled_pairs(root, day)
            ):
                print(f"Confirmed advance-published board from {day} against {today} schedule")
                continue
            raise ValueError(f"Stale board from {day}: {reason}")
    return entries


def collect(root=ROOT, now=None, event=None, fetch=None):
    now = now or datetime.datetime.now(ZoneInfo("America/Chicago"))
    event = event or os.environ.get("EVENT_NAME", "workflow_dispatch")
    if event == "schedule" and not (6*60+15 <= now.hour*60+now.minute <= 11*60+45):
        print("Outside scheduled collection window")
        return
    today = now.strftime("%Y-%m-%d")
    output = root / today / "lines.csv"
    prior = history(root, today)
    minimum = minimum_entries(root, today)
    print(f"Minimum valid rotation entries for {today}: {minimum}")
    if output.exists():
        try:
            validate(output.read_bytes(), prior, minimum, root, today)
        except (OSError, UnicodeError, ValueError) as exc:
            print(f"::warning::Invalidating existing {output}: {exc}")
            output.unlink()
        else:
            if event == "schedule":
                print("Today's validated spreadsheet already collected")
                return
    # Never replace an existing valid board with an invalid or stale download.
    try:
        data = (fetch or download)()
        entries = validate(data, prior, minimum, root, today)
    except (OSError, UnicodeError, ValueError) as exc:
        print(f"::warning::Greg's current board unavailable: {exc}; "
              f"{'retaining previously validated file' if output.exists() else 'leaving today pending for retry'}")
        return
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(data)
    print(f"Saved {output}: {len(entries)} rotation entries, {len(pairs(entries))} complete matchups")


def download():
    request = urllib.request.Request(URL, headers={
        "User-Agent": "Mozilla/5.0", "Cache-Control": "no-cache", "Pragma": "no-cache"
    })
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


if __name__ == "__main__":
    collect()
