"""
Queries on the tracker database (spots_tracks.db, written by tracker.py) for the heatmap endpoints.

Used by emitter.py (Python 2.7) and tools/dev_server.py (Python 3), so keep it compatible with both.

    heatmap(db, days, band)  density grid cells summed over the last `days` UTC days (0 = all)
    tracks(db, hours, band)  raw positions of the last `hours`, split into tracks per aircraft
"""
from __future__ import division

import math
import os
import sqlite3
import time

BANDS = {'all': (0, 1, 2, 3), 'low': (0,), 'mid': (1,), 'high': (2,)}
BAND_ALT = {'low': (None, 3000), 'mid': (3000, 8000), 'high': (8000, None)}
MAX_TRACK_HOURS = 168
SEG_MAX_S = 90.0
SEG_MAX_KM = 25.0
CACHE_S = 120

_cache = {}


class NoData(Exception):
    pass


def _connect(db):
    if not os.path.exists(db):
        raise NoData('No tracker database yet')
    return sqlite3.connect(db, timeout=10)


def _cached(key, fn):
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < CACHE_S:
        return hit[1]
    value = fn()
    _cache[key] = (time.time(), value)
    if len(_cache) > 50:
        for k in sorted(_cache, key=lambda k: _cache[k][0])[:25]:
            del _cache[k]
    return value


def _meta(c):
    meta = dict(c.execute('SELECT key, value FROM meta').fetchall())
    total, aircraft = c.execute('SELECT COUNT(*), COUNT(DISTINCT icao) FROM positions').fetchone()
    return {
        'started': float(meta.get('started', 0)),
        'cell': float(meta.get('cell', 0.005)),
        'total_positions': total,
        'total_aircraft': aircraft,
        'raw_days': 90
    }


def _parse_band(band):
    band = band if band in BANDS else 'all'
    return band, BANDS[band]


def heatmap(db, days=7, band='all'):
    days = max(0, min(int(days), 100000))
    band, bands = _parse_band(band)

    def build():
        c = _connect(db)
        try:
            info = _meta(c)
            cell = info['cell']
            today = int(time.time() // 86400)
            sql = 'SELECT cy, cx, SUM(n) FROM grid WHERE band IN (%s)' % ','.join('?' * len(bands))
            args = list(bands)
            if days:
                sql += ' AND day > ?'
                args.append(today - days)
            sql += ' GROUP BY cy, cx'
            cells = [[round((cy + 0.5) * cell, 4), round((cx + 0.5) * cell, 4), n]
                     for cy, cx, n in c.execute(sql, args)]
            since = time.time() - days * 86400 if days else 0
            n_pos = c.execute('SELECT COUNT(*) FROM positions WHERE ts >= ?', (since,)).fetchone()[0]
        finally:
            c.close()
        info.update({'days': days, 'band': band, 'positions': n_pos,
                     'max': max([x[2] for x in cells]) if cells else 0, 'cells': cells})
        return info
    return _cached(('heat', db, days, band), build)


def _km(lat1, lon1, lat2, lon2):
    r = math.radians
    dp, dl = r(lat2 - lat1), r(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(r(lat1)) * math.cos(r(lat2)) * math.sin(dl / 2) ** 2
    return 2 * 6371.0 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def tracks(db, hours=24, band='all'):
    hours = max(1, min(int(hours), MAX_TRACK_HOURS))
    band, _ = _parse_band(band)
    lo, hi = BAND_ALT.get(band, (None, None))

    def build():
        c = _connect(db)
        try:
            info = _meta(c)
            rows = c.execute('SELECT ts, icao, callsign, lat, lon, alt FROM positions WHERE ts >= ? '
                             'ORDER BY icao, ts', (time.time() - hours * 3600,)).fetchall()
        finally:
            c.close()
        out, cur, prev = [], None, None
        for ts, icao, cs, lat, lon, alt in rows:
            if band != 'all' and (alt is None or (lo is not None and alt < lo) or (hi is not None and alt >= hi)):
                prev = None          # outside the band: break the track here
                continue
            if (prev is None or prev[1] != icao or ts - prev[0] > SEG_MAX_S or
                    _km(prev[2], prev[3], lat, lon) > SEG_MAX_KM):
                cur = {'icao': icao, 'cs': cs or '', 'pts': []}
                out.append(cur)
            elif cs and not cur['cs']:
                cur['cs'] = cs
            cur['pts'].append([lat, lon, alt])
            prev = (ts, icao, lat, lon)
        info.update({'hours': hours, 'band': band, 'positions': sum(len(t['pts']) for t in out),
                     'tracks': [t for t in out if len(t['pts']) > 1],
                     'points': [t['pts'][0] for t in out if len(t['pts']) == 1]})
        return info
    return _cached(('tracks', db, hours, band), build)
