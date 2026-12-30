#!/usr/bin/env python3
"""Read-only API on the missions database.

GET /api/upcoming?hours=24&...  missions not finished yet, starting within the next N hours
                                or, with day=YYYY-MM-DD, those of one UTC day (today or later)
GET /api/matches?after=&...     every mission not finished yet, by pages of about 200 (whole slots);
                                "after" is the cursor given by the previous page
GET /api/filters                possible filter values + current season
GET /api/missions?...&period=&page=

The mission lists accept the same filters: mission=, biome=, mutator=, warning=, length=, season=.
mission, biome, mutator and warning accept several values separated by commas; mutator=none and
warning=none select the missions without a mutator / without any warning. A mission matches the
warning filter when it has at least one of the selected warnings, or all of them with warning_mode=all.
"""
import json
import os
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DB_PATH = os.environ.get("DRG_DB", "/data/drg.db")
# Forced current season; when empty it is deduced from the data (see recent_season).
FORCED_SEASON = os.environ.get("DRG_CURRENT_SEASON", "")
SLOT_DURATION = timedelta(minutes=30)
SEASON_MARGIN = timedelta(days=14)  # see filters()
PER_PAGE = 50
MATCHES_PER_PAGE = 200
NO_MUTATOR = NO_WARNING = "none"
FILTERS_CACHE_SECONDS = 300  # the filter values only change with a new collection


@contextmanager
def connection():
    db = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    try:
        yield db
    finally:
        db.close()


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def as_dict(row):
    m = dict(row)
    m["warnings"] = json.loads(m["warnings"])
    m["seasons"] = json.loads(m["seasons"])
    del m["id"], m["day"]
    return m


COLUMNS = "id, start, day, biome, mission, secondary, length, complexity, warnings, mutator, name, seasons"


def choice(params, key):
    return [v for v in params.get(key, "").split(",") if v]


def filter_conditions(params):
    """SQL conditions for the filters shared by the mission lists."""
    conditions, values = [], []
    for key in ("mission", "biome"):  # comma-separated lists
        selected = choice(params, key)
        if selected:
            conditions.append(f"{key} IN ({','.join('?' * len(selected))})")
            values.extend(selected)
    mutators = choice(params, "mutator")
    if mutators:
        named = [m for m in mutators if m != NO_MUTATOR]
        parts = [f"mutator IN ({','.join('?' * len(named))})"] if named else []
        if NO_MUTATOR in mutators:
            parts.append("mutator IS NULL")
        conditions.append(f"({' OR '.join(parts)})")
        values.extend(named)
    warnings = choice(params, "warning")
    if warnings:
        # warnings is a JSON list of strings: looking for the quoted value is an exact match.
        parts = ["instr(warnings, ?) > 0" for w in warnings if w != NO_WARNING]
        values.extend(json.dumps(w, ensure_ascii=False) for w in warnings if w != NO_WARNING)  # as stored
        if NO_WARNING in warnings:
            parts.append("warnings = '[]'")
        # "any" (default): at least one of the selected warnings; "all": every one of them.
        joiner = " AND " if params.get("warning_mode") == "all" else " OR "
        conditions.append(f"({joiner.join(parts)})")
    if params.get("length"):
        conditions.append("length = ?")
        values.append(int(params["length"]))
    if params.get("season"):
        # seasons is a JSON list of strings: looking for the quoted value is an exact match.
        conditions.append("instr(seasons, ?) > 0")
        values.append(json.dumps(params["season"]))
    return conditions, values


def upcoming(params):
    hours = min(int(params.get("hours", "24")), 24 * 14)
    now = datetime.now(timezone.utc)
    after, until, first_day = iso(now - SLOT_DURATION), iso(now + timedelta(hours=hours)), now.date()
    if params.get("day"):
        day = datetime.strptime(params["day"], "%Y-%m-%d").replace(tzinfo=timezone.utc)
        if day.date() < first_day or params["day"] != day.date().isoformat():
            raise ValueError("invalid day")
        first_day = day.date()
        after = max(after, iso(day - timedelta(seconds=1)))
        until = iso(day + timedelta(days=1, seconds=-1))
    conditions, values = filter_conditions(params)
    conditions = ["start > ?", "start <= ?"] + conditions
    values = [after, until] + values
    with connection() as db:
        rows = db.execute(
            f"SELECT {COLUMNS} FROM missions WHERE {' AND '.join(conditions)} ORDER BY start, biome, id",
            values,
        ).fetchall()
        known_until = db.execute("SELECT MAX(start) FROM missions").fetchone()[0]
        known_days = {r[0] for r in db.execute(
            "SELECT DISTINCT day FROM missions WHERE day BETWEEN ? AND ?", (first_day.isoformat(), until[:10]))}
    missing_days = []
    while known_until and first_day.isoformat() <= min(until, known_until)[:10]:
        if first_day.isoformat() not in known_days:
            missing_days.append(first_day.isoformat())
        first_day += timedelta(days=1)
    return {"missions": [as_dict(r) for r in rows], "known_until": known_until, "missing_days": missing_days}


def matches(params):
    after = iso(datetime.now(timezone.utc) - SLOT_DURATION)
    cursor = params.get("after")
    if cursor:
        after = max(after, iso(datetime.strptime(cursor, "%Y-%m-%dT%H:%M:%SZ")))
    conditions, values = filter_conditions(params)
    where = " AND ".join(["start > ?"] + conditions)
    values = [after] + values
    total, missions, more = None, [], False
    with connection() as db:
        if not cursor:
            total = db.execute(f"SELECT COUNT(*) FROM missions WHERE {where}", values).fetchone()[0]
        for row in db.execute(f"SELECT {COLUMNS} FROM missions WHERE {where} ORDER BY start, biome, id", values):
            if len(missions) >= MATCHES_PER_PAGE and row["start"] != missions[-1]["start"]:
                more = True
                break
            missions.append(as_dict(row))
    return {"total": total, "missions": missions, "after": missions[-1]["start"] if more else None}


def recent_season(db, until):
    """Most recent season of the missions known up to a given time, over the two days before now, or
    before the last of these missions when it is older. None without any mission."""
    if FORCED_SEASON:
        return FORCED_SEASON
    last = db.execute("SELECT MAX(start) FROM missions WHERE start <= ?", (iso(until),)).fetchone()[0]
    if not last:
        return None
    last = min(iso(datetime.now(timezone.utc)), last)
    since = iso(datetime.strptime(last, "%Y-%m-%dT%H:%M:%SZ") - timedelta(days=2))
    seasons = [r[0] for r in db.execute(
        "SELECT DISTINCT j.value FROM missions, json_each(missions.seasons) j WHERE start BETWEEN ? AND ?",
        (since, iso(until)))]
    seasons = [s for s in seasons if s[1:].isdigit()]
    return max(seasons, key=lambda s: int(s[1:]), default=None)


_filters_cache = {"at": 0.0, "value": None}


def filters(_params):
    if _filters_cache["value"] and time.monotonic() - _filters_cache["at"] < FILTERS_CACHE_SECONDS:
        return _filters_cache["value"]
    with connection() as db:
        missions = [r[0] for r in db.execute("SELECT DISTINCT mission FROM missions ORDER BY 1")]
        biomes = [r[0] for r in db.execute("SELECT DISTINCT biome FROM missions ORDER BY 1")]
        mutators = [r[0] for r in db.execute(
            "SELECT DISTINCT mutator FROM missions WHERE mutator IS NOT NULL ORDER BY 1")]
        warnings = [r[0] for r in db.execute(
            "SELECT DISTINCT j.value FROM (SELECT DISTINCT warnings FROM missions) w, json_each(w.warnings) j ORDER BY 1")]
        seasons = [r[0] for r in db.execute(
            "SELECT DISTINCT j.value FROM (SELECT DISTINCT seasons FROM missions) s, json_each(s.seasons) j ORDER BY 1")]
        first, last = db.execute("SELECT MIN(start), MAX(start) FROM missions").fetchone()
        now = datetime.now(timezone.utc)
        season = recent_season(db, now + SEASON_MARGIN) or "s0"
        # Default of the history: just after a season starts, the archive hardly has any of its missions.
        archive_season = recent_season(db, now - SEASON_MARGIN) or season
    value = {"missions": missions, "biomes": biomes, "mutators": mutators, "warnings": warnings, "seasons": seasons,
             "current_season": season, "archive_season": archive_season, "archive_since": first, "known_until": last}
    _filters_cache.update(at=time.monotonic(), value=value)
    return value


def search(params):
    conditions, values = filter_conditions(params)
    now = iso(datetime.now(timezone.utc))
    period = params.get("period", "past")
    if period == "past":
        conditions.append("start <= ?")
        values.append(now)
        order = "start DESC, biome, id DESC"
    elif period == "upcoming":
        conditions.append("start > ?")
        values.append(now)
        order = "start ASC, biome, id"
    else:
        order = "start DESC, biome, id DESC"

    where = f"WHERE {' AND '.join(conditions)}" if conditions else ""
    page = max(1, int(params.get("page", "1")))
    with connection() as db:
        total = db.execute(f"SELECT COUNT(*) FROM missions {where}", values).fetchone()[0]
        rows = db.execute(
            f"SELECT {COLUMNS} FROM missions {where} ORDER BY {order} LIMIT ? OFFSET ?",
            values + [PER_PAGE, (page - 1) * PER_PAGE],
        ).fetchall()
    return {"total": total, "page": page, "per_page": PER_PAGE, "missions": [as_dict(r) for r in rows]}


ROUTES = {"/api/upcoming": upcoming, "/api/matches": matches, "/api/filters": filters, "/api/missions": search}


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlparse(self.path)
        action = ROUTES.get(url.path)
        if not action:
            return self.respond(404, {"error": "not found"})
        params = {k: v[0] for k, v in parse_qs(url.query).items()}
        try:
            self.respond(200, action(params))
        except ValueError:
            self.respond(400, {"error": "invalid parameter"})
        except Exception as e:
            self.log_error("error: %r", e)
            self.respond(500, {"error": "internal error"})

    def respond(self, code, content):
        body = json.dumps(content, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8000), Handler).serve_forever()
