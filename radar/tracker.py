#!/usr/bin/env python3
"""
Spots tracker: collects aircraft positions for heatmaps of flight corridors.

Runs next to radar.py (no changes to it). Once a second it asks the radar's message server
(port 5051, "GET DATA STR") for the current aircraft, and stores every new position in SQLite:

  positions  raw positions (time, ICAO, call sign, lat, lon, altitude, heading, speed), kept RAW_DAYS
  grid       density grid: per UTC day, altitude band and 0.005 degree cell, the number of aircraft
             passes. Consecutive positions of the same aircraft are drawn into the grid as a line,
             so sparse positions still form corridors. Kept forever (small).
  meta       collection start time, grid cell size, version

Bad decodes are filtered: positions further than MAX_RANGE_KM from the receiver, and jumps that
imply a speed above MAX_SPEED_KMH, are dropped. Writes are batched every FLUSH_S seconds.

Written for the Python 3.4 on rpi3 (Raspbian Jessie); standard library only.

    $ python3 tracker.py [--db spots_tracks.db] [--host 127.0.0.1] [--port 5051]
"""
import argparse
import json
import logging
import logging.handlers
import math
import os
import signal
import socket
import sqlite3
import time

__author__ = 'Wolfrax'
VERSION = '1.0'

CELL = 0.005            # grid cell size in degrees (~550 m north-south, ~300 m east-west at 56 N)
MAX_RANGE_KM = 450.0    # positions further from the receiver are decode errors
MAX_SPEED_KMH = 1200.0  # implied speed between two positions above this: decode error
SEG_MAX_S = 90.0        # join consecutive positions into a line if at most this far apart in time...
SEG_MAX_KM = 25.0       # ...and in distance
TRACK_GONE_S = 300.0    # forget an aircraft's last position after this long
RAW_DAYS = 90           # keep raw positions this long
POLL_S = 1.0
FLUSH_S = 30.0
BANDS = ((3000, 0), (8000, 1))   # altitude (m) below limit -> band; above 8000 m: 2; unknown: 3

HERE = os.path.dirname(os.path.abspath(__file__))


def km(lat1, lon1, lat2, lon2):
    r = math.radians
    dp, dl = r(lat2 - lat1), r(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(r(lat1)) * math.cos(r(lat2)) * math.sin(dl / 2) ** 2
    return 2 * 6371.0 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def num(v):
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def band(alt):
    if alt is None:
        return 3
    for limit, b in BANDS:
        if alt < limit:
            return b
    return 2


def cell(lat, lon):
    return int(math.floor(lat / CELL)), int(math.floor(lon / CELL))


def segment_cells(lat1, lon1, lat2, lon2):
    """Grid cells touched by the straight line between two positions (sampled at half a cell)."""
    steps = max(1, int(max(abs(lat2 - lat1), abs(lon2 - lon1)) / (CELL / 2)))
    cells = set()
    for i in range(steps + 1):
        f = i / float(steps)
        cells.add(cell(lat1 + f * (lat2 - lat1), lon1 + f * (lon2 - lon1)))
    return cells


class Store(object):
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=NORMAL')
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS positions (
                ts REAL NOT NULL, icao TEXT NOT NULL, callsign TEXT,
                lat REAL NOT NULL, lon REAL NOT NULL, alt INTEGER, heading INTEGER, speed INTEGER);
            CREATE INDEX IF NOT EXISTS positions_ts ON positions (ts);
            CREATE TABLE IF NOT EXISTS grid (
                day INTEGER NOT NULL, band INTEGER NOT NULL, cy INTEGER NOT NULL, cx INTEGER NOT NULL,
                n INTEGER NOT NULL, PRIMARY KEY (day, band, cy, cx)) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
        ''')
        self.db.execute("INSERT OR IGNORE INTO meta VALUES ('started', ?)", (str(time.time()),))
        self.db.execute("INSERT OR REPLACE INTO meta VALUES ('cell', ?)", (str(CELL),))
        self.db.execute("INSERT OR REPLACE INTO meta VALUES ('version', ?)", (VERSION,))
        self.db.commit()
        self.rows = []
        self.grid = {}       # (day, band, cy, cx) -> increment

    def add_position(self, row):
        self.rows.append(row)

    def add_cells(self, ts, b, cells):
        day = int(ts // 86400)
        for cy, cx in cells:
            k = (day, b, cy, cx)
            self.grid[k] = self.grid.get(k, 0) + 1

    def flush(self):
        if not self.rows and not self.grid:
            return 0, 0
        n_rows, n_cells = len(self.rows), len(self.grid)
        with self.db:   # one transaction
            self.db.executemany('INSERT INTO positions VALUES (?, ?, ?, ?, ?, ?, ?, ?)', self.rows)
            for (day, b, cy, cx), inc in self.grid.items():
                cur = self.db.execute('UPDATE grid SET n = n + ? WHERE day = ? AND band = ? AND cy = ? AND cx = ?',
                                      (inc, day, b, cy, cx))
                if cur.rowcount == 0:
                    self.db.execute('INSERT INTO grid VALUES (?, ?, ?, ?, ?)', (day, b, cy, cx, inc))
        self.rows, self.grid = [], {}
        return n_rows, n_cells

    def prune(self):
        with self.db:
            cur = self.db.execute('DELETE FROM positions WHERE ts < ?', (time.time() - RAW_DAYS * 86400,))
        return cur.rowcount

    def close(self):
        self.flush()
        self.db.close()


class Tracker(object):
    def __init__(self, store, rx_lat, rx_lon, logger):
        self.store = store
        self.rx = (rx_lat, rx_lon)
        self.log = logger
        self.last = {}        # icao -> (ts, lat, lon, alt)  last accepted position
        self.candidate = {}   # icao -> (ts, lat, lon, alt)  last rejected position (to recover from a bad anchor)
        self.seen = {}        # icao -> (lat, lon) as last reported by the radar
        self.stats = {'accepted': 0, 'range': 0, 'jump': 0, 'segments': 0}

    def _plausible(self, a, ts, lat, lon):
        if a is None or ts - a[0] > SEG_MAX_S * 2:
            return True
        dt = max(ts - a[0], 1.0)
        return km(a[1], a[2], lat, lon) / dt * 3600.0 <= MAX_SPEED_KMH

    def update(self, blips, ts):
        for b in blips:
            icao = str(b.get('ICAO24', '')).lower()
            lat, lon = num(b.get('latitude')), num(b.get('longitude'))
            if not icao or lat is None or lon is None:
                continue
            if self.seen.get(icao) == (lat, lon):
                continue                                    # no new position since last poll
            self.seen[icao] = (lat, lon)
            if abs(lat) > 90 or abs(lon) > 180 or km(self.rx[0], self.rx[1], lat, lon) > MAX_RANGE_KM:
                self.stats['range'] += 1
                continue
            alt = num(b.get('altitude'))
            prev = self.last.get(icao)
            if not self._plausible(prev, ts, lat, lon):
                cand = self.candidate.get(icao)
                if cand is None or not self._plausible(cand, ts, lat, lon):
                    self.candidate[icao] = (ts, lat, lon, alt)
                    self.stats['jump'] += 1
                    continue
                prev = None                                 # two consistent points: the old anchor was bad
            self.candidate.pop(icao, None)
            self.stats['accepted'] += 1
            heading, speed = num(b.get('heading')), num(b.get('velocity'))
            self.store.add_position((ts, icao, str(b.get('call_sign', '')).strip() or None, lat, lon,
                                     int(alt) if alt is not None else None,
                                     int(heading) if heading is not None else None,
                                     int(speed) if speed is not None else None))
            if prev and ts - prev[0] <= SEG_MAX_S and km(prev[1], prev[2], lat, lon) <= SEG_MAX_KM:
                alts = [x for x in (prev[3], alt) if x is not None]
                bnd = band(sum(alts) / len(alts) if alts else None)
                self.store.add_cells(ts, bnd, segment_cells(prev[1], prev[2], lat, lon))
                self.stats['segments'] += 1
            else:
                self.store.add_cells(ts, band(alt), [cell(lat, lon)])
            self.last[icao] = (ts, lat, lon, alt)

        for d in (self.last, self.candidate):
            for icao in [k for k, v in d.items() if ts - v[0] > TRACK_GONE_S]:
                del d[icao]
        if len(self.seen) > 5000:
            self.seen = {}


def fetch(host, port):
    sock = socket.create_connection((host, port), timeout=5)
    try:
        sock.sendall(b'GET DATA STR')
        chunks = []
        while True:
            data = sock.recv(65536)
            if not data:
                break
            chunks.append(data)
    finally:
        sock.close()
    return json.loads(b''.join(chunks).decode('utf-8'))


def receiver_position():
    try:
        with open(os.path.join(HERE, 'spots_config.json')) as f:
            cfg = json.load(f)
        return float(cfg['user latitude']), float(cfg['user longitude'])
    except Exception:
        return 55.732727, 13.172479


def main():
    ap = argparse.ArgumentParser(description='Collect aircraft positions for spots heatmaps')
    ap.add_argument('--db', default=os.path.join(HERE, 'spots_tracks.db'))
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--port', type=int, default=5051)
    ap.add_argument('--log', default=os.path.join(HERE, 'spots_tracker.log'))
    ap.add_argument('--duration', type=float, default=0, help='stop after this many seconds (testing)')
    args = ap.parse_args()

    log = logging.getLogger('spots.Tracker')
    log.setLevel(logging.INFO)
    h = logging.handlers.RotatingFileHandler(args.log, maxBytes=1048576, backupCount=3)
    h.setFormatter(logging.Formatter('%(asctime)s - %(name)s - %(levelname)s - %(message)s'))
    log.addHandler(h)

    stop = {'now': False}

    def on_signal(signum, frame):
        stop['now'] = True
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    rx = receiver_position()
    store = Store(args.db)
    tracker = Tracker(store, rx[0], rx[1], log)
    log.info('Tracker %s started, db %s, receiver %.4f %.4f, cell %s', VERSION, args.db, rx[0], rx[1], CELL)

    t0 = time.time()
    last_flush = last_report = last_prune = t0
    errors = 0
    totals = {'rows': 0, 'cells': 0}
    try:
        while not stop['now']:
            now = time.time()
            try:
                tracker.update(fetch(args.host, args.port), now)
                if errors:
                    log.info('Radar reachable again after %d failed polls', errors)
                errors = 0
            except Exception as e:
                errors += 1
                if errors == 1 or errors % 300 == 0:
                    log.warning('Cannot read radar at %s:%d (%d failures): %s', args.host, args.port, errors, e)
            if now - last_flush >= FLUSH_S:
                r, c = store.flush()
                totals['rows'] += r
                totals['cells'] += c
                last_flush = now
            if now - last_report >= 3600:
                log.info('Last hour: %s, stored %d positions, %d cell updates',
                         tracker.stats, totals['rows'], totals['cells'])
                tracker.stats = dict.fromkeys(tracker.stats, 0)
                totals = {'rows': 0, 'cells': 0}
                last_report = now
            if now - last_prune >= 86400:
                log.info('Pruned %d positions older than %d days', store.prune(), RAW_DAYS)
                last_prune = now
            if args.duration and now - t0 >= args.duration:
                break
            time.sleep(max(0.0, POLL_S - (time.time() - now)))
    finally:
        store.close()
        log.info('Tracker stopped: %s', tracker.stats)


if __name__ == '__main__':
    main()
