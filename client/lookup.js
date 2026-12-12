/*
 * Spots – aircraft, route and photo lookups for the web client.
 *
 * Sources (free, no key, called from the browser):
 *   https://api.adsbdb.com/v0/aircraft/<hex>    registration, type, operator, country
 *   https://api.adsbdb.com/v0/callsign/<cs>     airline and usual route (schedule data, not live)
 *   https://api.planespotters.net/pub/photos/hex/<hex>   photo + photographer (credit required)
 *
 * Results (also "not found") are cached in localStorage so each aircraft is looked up once:
 * aircraft and photos for 30 days, routes for 1 day. Requests are queued, two at a time.
 */
window.SpotsLookup = (function () {
    'use strict';

    var DAY = 86400000;
    var TTL = {ac: 30 * DAY, ph: 30 * DAY, rt: DAY, miss: DAY};
    var RETRY_MS = 5 * 60000;          // after a network error or rate limit
    var PREFIX = 'spots:';
    var mem = {};                      // key -> value (null = not found)
    var pending = {};                  // key -> true while queued/in flight
    var failedUntil = {};              // key -> timestamp
    var queue = [];
    var active = 0;
    var listeners = [];

    function now() { return Date.now(); }

    function load(key) {
        if (key in mem) return mem[key];
        try {
            var raw = localStorage.getItem(PREFIX + key);
            if (!raw) return undefined;
            var e = JSON.parse(raw);
            if (now() > e.x) { localStorage.removeItem(PREFIX + key); return undefined; }
            mem[key] = e.v;
            return e.v;
        } catch (err) { return undefined; }
    }

    function save(key, value, ttl) {
        mem[key] = value;
        try {
            localStorage.setItem(PREFIX + key, JSON.stringify({x: now() + ttl, v: value}));
        } catch (err) { /* storage full or disabled: memory cache only */ }
    }

    function prune() {
        try {
            for (var i = localStorage.length - 1; i >= 0; i--) {
                var k = localStorage.key(i);
                if (k && k.indexOf(PREFIX) === 0) {
                    var e = JSON.parse(localStorage.getItem(k) || '{}');
                    if (!e.x || now() > e.x) localStorage.removeItem(k);
                }
            }
        } catch (err) { /* ignore */ }
    }

    function notify() {
        listeners.forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
    }

    function fetchJSON(url) {
        var ctrl = window.AbortController ? new AbortController() : null;
        var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 10000) : null;
        return fetch(url, {signal: ctrl ? ctrl.signal : undefined}).then(function (r) {
            if (timer) clearTimeout(timer);
            if (r.status === 404) return null;                 // unknown: a valid answer
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        }, function (e) { if (timer) clearTimeout(timer); throw e; });
    }

    function pump() {
        while (active < 2 && queue.length) {
            (function (job) {
                active++;
                fetchJSON(job.url).then(function (json) {
                    var v = json ? job.parse(json) : null;
                    save(job.key, v, v ? job.ttl : TTL.miss);
                }).catch(function () {
                    failedUntil[job.key] = now() + RETRY_MS;
                }).then(function () {
                    delete pending[job.key];
                    active--;
                    notify();
                    pump();
                });
            })(queue.shift());
        }
    }

    function request(key, url, parse, ttl, urgent) {
        var v = load(key);
        if (v !== undefined) return v;
        if (pending[key]) return undefined;
        if (failedUntil[key] && now() < failedUntil[key]) return null;     // failed: show as unavailable until retry
        pending[key] = true;
        var job = {key: key, url: url, parse: parse, ttl: ttl};
        if (urgent) queue.unshift(job); else queue.push(job);
        pump();
        return undefined;
    }

    // ── Parsers: keep only what the UI uses ───────────────────────
    function parseAircraft(j) {
        var a = j && j.response && j.response.aircraft;
        if (!a) return null;
        return {
            reg: a.registration || '',
            type: a.type || '',
            icaoType: a.icao_type || '',
            maker: a.manufacturer || '',
            owner: a.registered_owner || '',
            country: a.registered_owner_country_name || '',
            photo: a.url_photo_thumbnail || ''
        };
    }

    function airport(p) {
        if (!p) return null;
        return {
            iata: p.iata_code || '', icao: p.icao_code || '', name: p.name || '',
            city: p.municipality || '', country: p.country_name || '',
            lat: p.latitude, lon: p.longitude
        };
    }

    function parseRoute(j) {
        var r = j && j.response && j.response.flightroute;
        if (!r) return null;
        return {
            iata: r.callsign_iata || '',
            airline: r.airline ? {name: r.airline.name || '', icao: r.airline.icao || '', iata: r.airline.iata || ''} : null,
            from: airport(r.origin),
            to: airport(r.destination)
        };
    }

    function parsePhoto(j) {
        var p = j && j.photos && j.photos[0];
        if (!p) return null;
        var t = p.thumbnail_large || p.thumbnail;
        return t ? {src: t.src, link: p.link, by: p.photographer || ''} : null;
    }

    // Airline flights look like "SAS1428": 3-letter ICAO airline code + a digit + up to 3 more.
    // Other call signs (registrations like SEJPT, military) have no route data.
    function isAirlineCallsign(cs) { return /^[A-Z]{3}[0-9][0-9A-Z]{0,3}$/.test(cs || ''); }

    prune();

    return {
        onUpdate: function (fn) { listeners.push(fn); },
        isAirlineCallsign: isAirlineCallsign,

        // Each returns the cached value (object; null for "not found" or a failed request) or undefined while loading.
        aircraft: function (hex, urgent) {
            hex = String(hex || '').toLowerCase();
            if (!/^[0-9a-f]{6}$/.test(hex)) return null;
            return request('ac:' + hex, 'https://api.adsbdb.com/v0/aircraft/' + hex, parseAircraft, TTL.ac, urgent);
        },
        route: function (cs, urgent) {
            cs = String(cs || '').trim().toUpperCase();
            if (!isAirlineCallsign(cs)) return null;
            return request('rt:' + cs, 'https://api.adsbdb.com/v0/callsign/' + cs, parseRoute, TTL.rt, urgent);
        },
        photo: function (hex) {
            hex = String(hex || '').toLowerCase();
            if (!/^[0-9a-f]{6}$/.test(hex)) return null;
            return request('ph:' + hex, 'https://api.planespotters.net/pub/photos/hex/' + hex, parsePhoto, TTL.ph, true);
        }
    };
})();
