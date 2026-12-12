/*
 * Spots – ADS-B web client (single page).
 * Reads the existing emitter endpoints; no backend changes needed:
 *   /spots/data        live aircraft ("blips"), polled every second
 *   /spots/statistics  receiver counters, polled every 10 s
 *   /spots/flight_db   flight counts (large), polled every 5 min
 *   /spots/logfile     radar log, loaded when the Log tab is opened
 * Aircraft type, registration, route and photo come from lookup.js (adsbdb.com, planespotters.net).
 */
(function () {
    'use strict';

    var RX = {lat: 55.732727, lon: 13.172479};      // receiver, Viltstigen 3
    var MAX_RANGE_KM = 600;                          // positions further away are decode errors
    var BLIP_TTL = 60;                               // radar "max blip ttl" (s)
    var TRAIL_MAX = 300;
    var DECODED_DF = [0, 4, 5, 11, 16, 17, 18, 20, 21];
    var POLL = {data: 1000, stats: 10000, flights: 300000, retry: 5000};

    var state = {
        aircraft: [],
        selected: null,
        sort: {key: 'dist', asc: true},
        trails: {},          // icao -> [[lat, lon], ...]
        markers: {},         // icao -> L.marker
        lines: {},           // icao -> L.polyline
        prevStats: null,     // {t, total, preambles}
        flights: null,
        logLoaded: false,
        statsPolls: 0,
        flightSel: null,     // call sign shown in the Flights tab info panel
        lastOk: 0
    };

    // ── Helpers ───────────────────────────────────────────────────
    function $(id) { return document.getElementById(id); }
    var Lookup = window.SpotsLookup;

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
        });
    }

    function num(v) {
        if (v === '' || v === null || v === undefined) return null;
        var n = parseFloat(v);
        return isFinite(n) ? n : null;
    }

    function fmt(n, dec) {
        if (n === null || n === undefined || !isFinite(n)) return '–';
        return n.toLocaleString('en-US', {minimumFractionDigits: dec || 0, maximumFractionDigits: dec || 0});
    }

    function compact(n) {
        if (n === null || n === undefined) return '–';
        if (n >= 1e9) return (n / 1e9).toFixed(2) + ' G';
        if (n >= 1e6) return (n / 1e6).toFixed(1) + ' M';
        if (n >= 1e4) return (n / 1e3).toFixed(1) + ' k';
        return fmt(n);
    }

    function distBearing(lat, lon) {
        var R = 6371, rad = Math.PI / 180;
        var p1 = RX.lat * rad, p2 = lat * rad, dp = (lat - RX.lat) * rad, dl = (lon - RX.lon) * rad;
        var a = Math.sin(dp / 2) * Math.sin(dp / 2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
        var d = 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        var y = Math.sin(dl) * Math.cos(p2);
        var x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
        var b = (Math.atan2(y, x) / rad + 360) % 360;
        return {d: d, b: b};
    }

    function gcKm(lat1, lon1, lat2, lon2) {
        var R = 6371, rad = Math.PI / 180;
        var dp = (lat2 - lat1) * rad, dl = (lon2 - lon1) * rad;
        var a = Math.sin(dp / 2) * Math.sin(dp / 2) +
            Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dl / 2) * Math.sin(dl / 2);
        return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    function link(href, text) {
        return '<a target="_blank" rel="noopener" href="' + esc(href) + '">' + esc(text) + '</a>';
    }

    function aptCode(p) { return p ? (p.iata || p.icao || '?') : '?'; }

    function compass(deg) {
        if (deg === null) return '';
        return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8];
    }

    function duration(sec) {
        var d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
        if (d > 0) return d + ' d ' + h + ' h';
        if (h > 0) return h + ' h ' + m + ' min';
        return m + ' min';
    }

    function getJSON(url, timeoutMs) {
        var ctrl = window.AbortController ? new AbortController() : null;
        var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 8000) : null;
        return fetch(url, {cache: 'no-store', signal: ctrl ? ctrl.signal : undefined}).then(function (r) {
            if (timer) clearTimeout(timer);
            if (!r.ok) throw new Error(url + ' → HTTP ' + r.status);
            return r.json();
        }, function (e) { if (timer) clearTimeout(timer); throw e; });
    }

    // Altitude (m) → colour: low green → teal → blue → violet → magenta (high)
    var ALT_STOPS = [[0, [22, 163, 74]], [2500, [8, 145, 178]], [6000, [37, 99, 235]], [9000, [124, 58, 237]], [12500, [192, 38, 211]]];
    function altColor(alt) {
        if (alt === null) return '#94a3b8';
        var s = ALT_STOPS;
        if (alt <= s[0][0]) return 'rgb(' + s[0][1].join(',') + ')';
        for (var i = 1; i < s.length; i++) {
            if (alt <= s[i][0]) {
                var f = (alt - s[i - 1][0]) / (s[i][0] - s[i - 1][0]);
                var c = s[i - 1][1].map(function (v, k) { return Math.round(v + f * (s[i][1][k] - v)); });
                return 'rgb(' + c.join(',') + ')';
            }
        }
        return 'rgb(' + s[s.length - 1][1].join(',') + ')';
    }

    function buildLegend() {
        var grad = ALT_STOPS.map(function (s) { return 'rgb(' + s[1].join(',') + ') ' + (s[0] / 125) + '%'; }).join(',');
        $('altLegend').innerHTML = '<span>0</span><span class="bar" style="background:linear-gradient(90deg,' +
            grad + ')"></span><span>12 500 m</span>';
    }

    // ── Normalise one blip from /spots/data ───────────────────────
    function normalise(b) {
        var a = {
            icao: String(b.ICAO24 || '').toLowerCase(),
            call_sign: String(b.call_sign || '').trim(),
            squawk: String(b.squawk || '').trim(),
            df: b.downlink_format,
            altitude: num(b.altitude),
            velocity: num(b.velocity),
            heading: num(b.heading),
            lat: num(b.latitude),
            lon: num(b.longitude),
            signal_strength: num(b.signal_strength),
            count: num(b.count),
            timestamp: num(b.timestamp),
            dist: null, bearing: null, hasPos: false
        };
        if (a.lat !== null && a.lon !== null && Math.abs(a.lat) <= 90 && Math.abs(a.lon) <= 180) {
            var db = distBearing(a.lat, a.lon);
            if (db.d <= MAX_RANGE_KM) {
                a.dist = db.d;
                a.bearing = db.b;
                a.hasPos = true;
            }
        }
        return a;
    }

    // ── Map ───────────────────────────────────────────────────────
    var map = L.map('map', {zoomControl: true, worldCopyJump: true, scrollWheelZoom: false}).setView([RX.lat, RX.lon], 8);
    // Wheel-zoom only after the map is clicked, so scrolling the page does not zoom the map
    map.on('click focus', function () { map.scrollWheelZoom.enable(); });
    map.on('mouseout blur', function () { map.scrollWheelZoom.disable(); });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 18,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(map);

    [50, 100, 200, 300].forEach(function (km) {
        L.circle([RX.lat, RX.lon], {
            radius: km * 1000, color: '#2563eb', weight: 1, opacity: .35, fill: false, dashArray: '4 6', interactive: false
        }).addTo(map);
        var north = RX.lat + km / 111.32;
        L.tooltip({permanent: true, direction: 'center', className: 'ring-label'})
            .setLatLng([north, RX.lon]).setContent(km + ' km').addTo(map);
    });
    L.circleMarker([RX.lat, RX.lon], {radius: 5, color: '#fff', weight: 2, fillColor: '#0f172a', fillOpacity: 1})
        .bindTooltip('Receiver – Viltstigen 3, Lund').addTo(map);

    var trailLayer = L.layerGroup().addTo(map);
    var planeLayer = L.layerGroup().addTo(map);
    var routeLayer = L.layerGroup().addTo(map);

    var PLANE_PATH = 'M12 2c.8 0 1.3.9 1.3 2v5.2l7.7 4.6v2l-7.7-2.3v4.6l2.2 1.6v1.6L12 20.4l-3.5.9v-1.6l2.2-1.6v-4.6L3 15.8v-2l7.7-4.6V4c0-1.1.5-2 1.3-2z';

    function planeIcon(a, selected) {
        var size = selected ? 30 : 24;
        var col = altColor(a.altitude);
        var html = '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" style="transform:rotate(' +
            (a.heading || 0) + 'deg)"><path d="' + PLANE_PATH + '" fill="' + col + '" stroke="' +
            (selected ? '#0f172a' : '#fff') + '" stroke-width="' + (selected ? 1.6 : 1) + '"/></svg>';
        return L.divIcon({className: 'plane-icon', html: html, iconSize: [size, size], iconAnchor: [size / 2, size / 2]});
    }

    function updateMap(list) {
        var seen = {};
        var showTrails = $('optTrails').checked;

        list.forEach(function (a) {
            if (!a.hasPos) return;
            seen[a.icao] = true;
            var pos = [a.lat, a.lon];
            var sel = a.icao === state.selected;
            var fade = a.timestamp === null ? 1 : Math.max(0.35, 1 - a.timestamp / BLIP_TTL);

            // trail
            var tr = state.trails[a.icao] || (state.trails[a.icao] = []);
            var last = tr[tr.length - 1];
            if (!last || last[0] !== pos[0] || last[1] !== pos[1]) {
                tr.push(pos);
                if (tr.length > TRAIL_MAX) tr.shift();
            }
            var line = state.lines[a.icao];
            if (!line) {
                line = state.lines[a.icao] = L.polyline(tr, {weight: 2, opacity: .65, interactive: false});
            }
            line.setLatLngs(tr);
            line.setStyle({color: altColor(a.altitude), weight: sel ? 3 : 2});
            if (showTrails && tr.length > 1) trailLayer.addLayer(line); else trailLayer.removeLayer(line);

            // marker
            var m = state.markers[a.icao];
            if (!m) {
                m = state.markers[a.icao] = L.marker(pos, {icon: planeIcon(a, sel), riseOnHover: true});
                m.on('click', (function (icao) { return function () { select(icao, false); }; })(a.icao));
                planeLayer.addLayer(m);
            } else {
                m.setLatLng(pos);
                m.setIcon(planeIcon(a, sel));
            }
            m.setOpacity(fade);
            m.setZIndexOffset(sel ? 1000 : 0);
            var ac = Lookup.aircraft(a.icao);
            var label = (a.call_sign || a.icao.toUpperCase()) + (ac && ac.icaoType ? ' · ' + ac.icaoType : '');
            if (!m.getTooltip()) {
                m.bindTooltip(esc(label), {permanent: true, direction: 'right', offset: [12, 0], className: 'plane-label'});
            } else {
                m.setTooltipContent(esc(label));
            }
        });

        // Remove aircraft that are gone (or lost their position)
        Object.keys(state.markers).forEach(function (icao) {
            if (!seen[icao]) {
                planeLayer.removeLayer(state.markers[icao]);
                delete state.markers[icao];
            }
        });
        Object.keys(state.lines).forEach(function (icao) {
            if (!seen[icao] && !list.some(function (a) { return a.icao === icao; })) {
                trailLayer.removeLayer(state.lines[icao]);
                delete state.lines[icao];
                delete state.trails[icao];
            }
        });

        drawRoute(list);

        if ($('optFollow').checked && state.selected && state.markers[state.selected]) {
            map.panTo(state.markers[state.selected].getLatLng(), {animate: true});
        }
    }

    // Usual route of the selected aircraft: origin → aircraft → destination
    function drawRoute(list) {
        routeLayer.clearLayers();
        var a = list.filter(function (x) { return x.icao === state.selected; })[0];
        if (!a || !a.hasPos || !a.call_sign) return;
        var rt = Lookup.route(a.call_sign);
        if (!rt || !rt.from || !rt.to || rt.from.lat === undefined || rt.to.lat === undefined) return;
        var pts = [[rt.from.lat, rt.from.lon], [a.lat, a.lon], [rt.to.lat, rt.to.lon]];
        L.polyline(pts, {color: '#2563eb', weight: 2, opacity: .7, dashArray: '6 6', interactive: false}).addTo(routeLayer);
        [rt.from, rt.to].forEach(function (p) {
            L.circleMarker([p.lat, p.lon], {radius: 4, color: '#2563eb', weight: 2, fillColor: '#fff', fillOpacity: 1})
                .bindTooltip(esc(aptCode(p)), {permanent: true, direction: 'top', offset: [0, -4], className: 'plane-label'})
                .addTo(routeLayer);
        });
    }

    // ── Aircraft table ────────────────────────────────────────────
    function sortList(list) {
        var k = state.sort.key, dir = state.sort.asc ? 1 : -1;
        var key = {
            call_sign: function (a) { return (a.call_sign || '~' + a.icao).toUpperCase(); },
            route: function (a) { var r = Lookup.route(a.call_sign); return r && r.from ? aptCode(r.from) + aptCode(r.to) : null; },
            type: function (a) { var ac = Lookup.aircraft(a.icao); return ac && ac.icaoType ? ac.icaoType : null; }
        }[k] || function (a) { return a[k]; };
        return list.slice().sort(function (x, y) {
            var a = key(x), b = key(y);
            if (a === null || a === '') return 1;      // empty values always last
            if (b === null || b === '') return -1;
            return a < b ? -dir : a > b ? dir : 0;
        });
    }

    function renderTable() {
        var list = sortList(state.aircraft);
        var rows = list.map(function (a) {
            var emergency = /^(7500|7600|7700)$/.test(a.squawk);
            var name = a.call_sign
                ? '<span class="cs">' + esc(a.call_sign) + '</span> <span class="icao">' + esc(a.icao) + '</span>'
                : '<span class="icao">' + esc(a.icao) + '</span>';
            var ac = Lookup.aircraft(a.icao), rt = Lookup.route(a.call_sign);
            var route = rt === undefined ? '<span class="muted">…</span>'
                : rt && rt.from && rt.to ? esc(aptCode(rt.from)) + ' → ' + esc(aptCode(rt.to)) : '–';
            var type = ac === undefined ? '<span class="muted">…</span>'
                : ac && ac.icaoType ? '<span title="' + esc((ac.maker + ' ' + ac.type).trim()) + '">' + esc(ac.icaoType) + '</span>' : '–';
            var dot = a.hasPos ? '<span class="dot" style="background:' + altColor(a.altitude) + '"></span>'
                : '<span class="dot none" title="No position"></span>';
            return '<tr data-icao="' + esc(a.icao) + '" class="' + (a.icao === state.selected ? 'selected ' : '') +
                (a.hasPos ? '' : 'nopos') + '">' +
                '<td>' + dot + name + '</td>' +
                '<td class="hide-sm">' + route + '</td>' +
                '<td class="hide-sm">' + type + '</td>' +
                '<td class="hide-md"' + (emergency ? ' style="color:#dc2626;font-weight:700"' : '') + '>' + esc(a.squawk || '–') + '</td>' +
                '<td class="num">' + fmt(a.altitude) + '</td>' +
                '<td class="num">' + fmt(a.velocity) + '</td>' +
                '<td class="num hide-md">' + (a.heading === null ? '–' : fmt(a.heading) + '°') + '</td>' +
                '<td class="num">' + (a.dist === null ? '–' : fmt(a.dist) + ' ' + compass(a.bearing)) + '</td>' +
                '<td class="num hide-md">' + fmt(a.signal_strength, 1) + '</td>' +
                '<td class="num">' + (a.timestamp === null ? '–' : fmt(a.timestamp) + ' s') + '</td>' +
                '</tr>';
        });
        $('tbAircraft').tBodies[0].innerHTML = rows.join('') ||
            '<tr><td colspan="10" class="muted" style="text-align:center;padding:1.5rem">No aircraft in range right now</td></tr>';

        var ths = $('tbAircraft').tHead.rows[0].cells;
        for (var i = 0; i < ths.length; i++) {
            var on = ths[i].getAttribute('data-sort') === state.sort.key;
            ths[i].classList.toggle('sorted', on);
            ths[i].classList.toggle('asc', on && state.sort.asc);
        }
    }

    $('tbAircraft').tHead.addEventListener('click', function (e) {
        var th = e.target.closest('th[data-sort]');
        if (!th) return;
        var k = th.getAttribute('data-sort');
        if (state.sort.key === k) state.sort.asc = !state.sort.asc;
        else state.sort = {key: k, asc: ['call_sign', 'route', 'type', 'dist', 'timestamp', 'squawk'].indexOf(k) >= 0};
        renderTable();
    });

    $('tbAircraft').tBodies[0].addEventListener('click', function (e) {
        var tr = e.target.closest('tr[data-icao]');
        if (tr) select(tr.getAttribute('data-icao'), true);
    });

    function select(icao, pan) {
        state.selected = state.selected === icao && !pan ? null : icao;
        if (pan && state.markers[icao]) map.panTo(state.markers[icao].getLatLng());
        renderTable();
        updateMap(state.aircraft);
        renderDetail();
    }

    var PLANE_RIGHT = '<svg viewBox="0 0 24 24" width="18" height="18" style="transform:rotate(90deg)"><path d="' +
        PLANE_PATH + '" fill="#2563eb" stroke="#fff" stroke-width="1"/></svg>';
    var detailKey = null;

    function lookupKey(v) { return v === undefined ? '?' : JSON.stringify(v); }

    // The card is rebuilt only when the selection or the looked-up data change;
    // the live values (and route progress) are updated in place every second.
    function renderDetail() {
        var a = state.aircraft.filter(function (x) { return x.icao === state.selected; })[0];
        var el = $('detail');
        if (!a) {
            detailKey = null;
            el.innerHTML = '<span class="muted">' + (state.selected ? 'Aircraft ' + esc(state.selected) +
                ' is no longer in range.' : 'Select an aircraft in the table or on the map.') + '</span>';
            return;
        }
        var ac = Lookup.aircraft(a.icao, true), rt = Lookup.route(a.call_sign, true), ph = Lookup.photo(a.icao);
        var key = [a.icao, a.call_sign, lookupKey(ac), lookupKey(rt), lookupKey(ph)].join('|');
        if (key !== detailKey) {
            detailKey = key;
            el.innerHTML = cardHtml(a, ac, rt, ph);
        }
        updateCardLive(a, ac, rt);
    }

    function photoHtml(ac, ph) {
        if (ph) {
            return '<a class="ac-photo" target="_blank" rel="noopener" href="' + esc(ph.link) + '">' +
                '<img src="' + esc(ph.src) + '" alt="Aircraft photo"></a>' +
                '<div class="ac-credit">© ' + esc(ph.by || 'photographer') + ' · Planespotters</div>';
        }
        if (ph === null && ac && ac.photo) {
            return '<span class="ac-photo"><img src="' + esc(ac.photo) + '" alt="Aircraft photo"></span>' +
                '<div class="ac-credit">airport-data.com</div>';
        }
        return '<span class="ac-photo empty">' + (ph === undefined ? 'Loading photo…' : 'No photo') + '</span>';
    }

    function cardHtml(a, ac, rt, ph) {
        var cs = a.call_sign;
        var sub = [];
        if (rt && rt.iata && rt.iata !== cs) sub.push(rt.iata);
        if (rt && rt.airline && rt.airline.name) sub.push(rt.airline.name);
        else if (ac && ac.owner) sub.push(ac.owner);

        var route;
        if (rt && rt.from && rt.to) {
            route = '<div class="route">' +
                '<div class="apt"><b>' + esc(aptCode(rt.from)) + '</b><span title="' + esc(rt.from.name) + '">' +
                esc(rt.from.city || rt.from.name) + '</span></div>' +
                '<div class="route-mid"><div class="route-bar"><div class="route-fill" id="rtFill"></div>' +
                '<span class="route-plane" id="rtPlane">' + PLANE_RIGHT + '</span></div>' +
                '<div class="route-note" id="rtNote"></div></div>' +
                '<div class="apt right"><b>' + esc(aptCode(rt.to)) + '</b><span title="' + esc(rt.to.name) + '">' +
                esc(rt.to.city || rt.to.name) + '</span></div></div>';
        } else if (rt === undefined) {
            route = '<div class="route-none">Looking up route…</div>';
        } else if (cs && Lookup.isAirlineCallsign(cs)) {
            route = '<div class="route-none">No route information for this flight.</div>';
        } else {
            route = '<div class="route-none">' + (cs ? 'Not an airline flight number, so no route information.'
                : 'No call sign received yet.') + '</div>';
        }

        var links = [link('https://globe.adsbexchange.com/?icao=' + a.icao, 'ADS-B Exchange')];
        if (ac && ac.reg) links.push(link('https://www.flightradar24.com/data/aircraft/' + ac.reg.toLowerCase(), 'Flightradar24'));
        else if (cs) links.push(link('https://www.flightradar24.com/' + cs, 'Flightradar24'));
        links.push(link('https://www.planespotters.net/hex/' + a.icao.toUpperCase(), 'Planespotters'));

        return '<div class="ac-top"><div class="ac-photo-wrap">' + photoHtml(ac, ph) + '</div>' +
            '<div class="ac-main"><div class="ac-title"><span class="ac-cs">' + esc(cs || a.icao.toUpperCase()) + '</span>' +
            (sub.length ? '<span class="muted">' + esc(sub.join(' · ')) + '</span>' : '') + '</div>' + route + '</div></div>' +
            '<div class="ac-facts" id="acFacts"></div>' +
            '<div class="ac-links">' + links.join('') + '</div>';
    }

    function fact(label, value) {
        return '<div><span>' + label + '</span>' + value + '</div>';
    }

    function updateCardLive(a, ac, rt) {
        var acType = ac === undefined ? '…' : ac ? esc((ac.maker + ' ' + ac.type).trim() || ac.icaoType || '–') : '–';
        var reg = ac === undefined ? '…' : ac && ac.reg ? esc(ac.reg) + (ac.country ? ' · ' + esc(ac.country) : '') : '–';
        var facts = $('acFacts');
        if (facts) {
            facts.innerHTML =
                fact('Aircraft', acType) +
                fact('Registration', reg) +
                fact('ICAO address', '<span class="icao">' + esc(a.icao) + '</span>') +
                fact('Altitude', fmt(a.altitude) + ' m') +
                fact('Speed', fmt(a.velocity) + ' km/h' + (a.heading === null ? '' : ' · ' + fmt(a.heading) + '°')) +
                fact('From receiver', a.hasPos ? fmt(a.dist, 1) + ' km ' + compass(a.bearing) : 'No position yet') +
                fact('Squawk', esc(a.squawk || '–')) +
                fact('Signal', fmt(a.signal_strength, 1) + ' %');
        }
        var fill = $('rtFill'), plane = $('rtPlane'), note = $('rtNote');
        if (!fill || !rt || !rt.from || !rt.to) return;
        var total = gcKm(rt.from.lat, rt.from.lon, rt.to.lat, rt.to.lon);
        if (!a.hasPos || !(total > 0)) {
            fill.style.width = '0';
            plane.style.display = 'none';
            note.textContent = fmt(total) + ' km · usual route';
            return;
        }
        var dO = gcKm(rt.from.lat, rt.from.lon, a.lat, a.lon), dD = gcKm(a.lat, a.lon, rt.to.lat, rt.to.lon);
        var pct = Math.max(0, Math.min(100, 100 * dO / (dO + dD)));
        fill.style.width = pct + '%';
        plane.style.display = '';
        plane.style.left = pct + '%';
        note.textContent = (dO + dD > total * 1.3 + 100)
            ? 'Position does not match the usual route'
            : fmt(Math.min(dO, total)) + ' of ' + fmt(total) + ' km flown · usual route';
    }

    // ── Live badge ────────────────────────────────────────────────
    function setBadge(ok, text) {
        var b = $('liveBadge');
        b.className = 'badge ' + (ok ? 'badge-live' : 'badge-down');
        b.textContent = text;
    }

    // ── Pollers ───────────────────────────────────────────────────
    function pollData() {
        getJSON('/spots/data').then(function (blips) {
            if (!Array.isArray(blips)) throw new Error('unexpected data');
            state.aircraft = blips.map(normalise);
            state.lastOk = Date.now();
            setBadge(true, 'Live');
            var withPos = state.aircraft.filter(function (a) { return a.hasPos; }).length;
            $('kAircraft').textContent = state.aircraft.length;
            $('kAircraftSub').textContent = withPos + ' with position';
            $('tableInfo').textContent = state.aircraft.length + ' tracked · ' + withPos + ' on map';
            renderTable();
            updateMap(state.aircraft);
            renderDetail();
            setTimeout(pollData, POLL.data);
        }).catch(function () {
            setBadge(false, 'Receiver offline');
            setTimeout(pollData, POLL.retry);
        });
    }

    var dfChart = null;

    function dfSeries(s, log) {
        var out = [];
        for (var i = 0; i < 32; i++) {
            var v = num(s['df_' + i]);
            if (log && !v) v = null;            // log axis cannot show 0
            out.push({y: v, color: DECODED_DF.indexOf(i) >= 0 ? '#2563eb' : '#cbd5e1'});
        }
        return out;
    }

    function renderStats(s) {
        var now = Date.now() / 1000;
        var total = num(s.df_total), pre = num(s.valid_preambles);

        if (state.prevStats) {
            var dt = now - state.prevStats.t;
            if (dt > 0 && total >= state.prevStats.total) {
                $('kMsgRate').textContent = fmt((total - state.prevStats.total) / dt, 1);
                $('kPreRate').textContent = fmt((pre - state.prevStats.pre) / dt);
            }
        }
        state.prevStats = {t: now, total: total, pre: pre};

        var crcOk = num(s.valid_crc), crcBad = num(s.not_valid_crc);
        var crcPct = crcOk !== null && crcBad !== null && (crcOk + crcBad) > 0 ? 100 * crcOk / (crcOk + crcBad) : null;
        $('kCrc').textContent = crcPct === null ? '' : fmt(crcPct, 2) + ' % pass CRC';
        $('kIcao').textContent = compact(num(s.no_unique_icao));

        var latest = num(s.latest_start_time);
        $('navMeta').innerHTML = 'Version ' + esc(s.spots_version || '?') + '<br>' +
            (latest ? 'Up ' + duration(now - latest) : '');

        var rows = [
            ['Version', esc(s.spots_version || '–')],
            ['Collecting since', esc(s.start_time_string || '–')],
            ['Latest restart', esc(s.latest_start_time_string || '–')],
            ['Uptime', latest ? duration(now - latest) : '–'],
            ['Valid preambles', fmt(pre)],
            ['Valid CRC', fmt(crcOk)],
            ['Failed CRC', fmt(crcBad)],
            ['CRC pass rate', crcPct === null ? '–' : fmt(crcPct, 3) + ' %'],
            ['Decoded messages', fmt(total)],
            ['Unique ICAO', fmt(num(s.no_unique_icao))],
            ['Flight messages', fmt(num(s.flights))]
        ];
        $('tbReceiver').innerHTML = rows.map(function (r) {
            return '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>';
        }).join('');

        state.lastStats = s;
        var log = $('optLog').checked;
        if (!dfChart) {
            var cats = [];
            for (var i = 0; i < 32; i++) cats.push('DF ' + i);
            dfChart = Highcharts.chart('chartDF', {
                chart: {type: 'column', style: {fontFamily: 'inherit'}, animation: false},
                title: {text: null},
                credits: {enabled: false},
                legend: {enabled: false},
                xAxis: {categories: cats, labels: {style: {fontSize: '10px', color: '#64748b'}}, lineColor: '#e2e8f0'},
                yAxis: {
                    type: log ? 'logarithmic' : 'linear', min: log ? 1 : 0, title: {text: null},
                    gridLineColor: '#eef2f7', labels: {style: {color: '#64748b'}}
                },
                tooltip: {
                    formatter: function () {
                        return '<b>' + this.x + '</b><br>' + fmt(this.y) + ' messages' +
                            (DECODED_DF.indexOf(this.point.index) >= 0 ? '' : '<br><span style="color:#64748b">not decoded</span>');
                    }
                },
                plotOptions: {column: {borderWidth: 0, borderRadius: 2, pointPadding: .08, groupPadding: .05}},
                series: [{name: 'Messages', data: dfSeries(s, log)}]
            });
        } else {
            dfChart.series[0].setData(dfSeries(s, log), true, false, false);
        }
    }

    $('optLog').addEventListener('change', function () {
        if (!dfChart) return;
        var log = this.checked;
        dfChart.yAxis[0].update({type: log ? 'logarithmic' : 'linear', min: log ? 1 : 0}, false);
        dfChart.series[0].setData(dfSeries(state.lastStats, log), true, false, false);
    });

    function pollStats() {
        getJSON('/spots/statistics').then(function (s) {
            renderStats(s);
            // second sample soon after start so the rate KPIs fill in quickly
            setTimeout(pollStats, state.statsPolls++ === 0 ? 3000 : POLL.stats);
        }).catch(function () { setTimeout(pollStats, POLL.stats); });
    }

    // ── Flights ───────────────────────────────────────────────────
    function flightRows(list, offset) {
        return '<thead><tr><th class="num">#</th><th>Call sign</th><th class="num">Count</th></tr></thead><tbody>' +
            list.map(function (f, i) {
                var rank = typeof offset === 'number' ? offset + i + 1 : f[2];
                return '<tr><td class="num muted">' + fmt(rank) + '</td><td><a href="#" class="fl-cs" data-cs="' +
                    esc(f[0]) + '">' + esc(f[0]) + '</a></td><td class="num">' + fmt(f[1]) + '</td></tr>';
            }).join('') + '</tbody>';
    }

    function renderFlights() {
        var db = state.flights;
        if (!db || !Array.isArray(db.flights)) return;
        var fl = db.flights;
        $('hdFlights').innerHTML = fmt(fl.length) + ' call signs <span class="muted small">· ' +
            fmt(num(db.total_cnt)) + ' flights since ' + esc(db.start_date || '?') + '</span>';
        $('kFlights').textContent = compact(num(db.total_cnt));
        $('kFlightsSub').textContent = fmt(fl.length) + ' distinct call signs';
        var n = Math.min(10, fl.length);
        $('tbTop').innerHTML = flightRows(fl.slice(0, n), 0);
        var start = Math.max(n, fl.length - 10);   // never repeat the top list
        $('tbBottom').innerHTML = flightRows(fl.slice(start), start);
        doSearch();
    }

    function doSearch() {
        var q = $('flightSearch').value.trim().toUpperCase();
        var searching = q.length > 0;
        $('flightsDefault').hidden = searching;
        $('flightsSearch').hidden = !searching;
        if (!searching || !state.flights) return;
        var hits = [];
        var fl = state.flights.flights;
        for (var i = 0; i < fl.length && hits.length < 50; i++) {
            if (String(fl[i][0]).toUpperCase().indexOf(q) >= 0) hits.push([fl[i][0], fl[i][1], i + 1]);
        }
        $('tbSearch').innerHTML = hits.length ? flightRows(hits) :
            '<tbody><tr><td class="muted">No call sign matches “' + esc(q) + '”.</td></tr></tbody>';
    }
    $('flightSearch').addEventListener('input', doSearch);

    $('tab-flights').addEventListener('click', function (e) {
        var a = e.target.closest('a.fl-cs');
        if (a) {
            e.preventDefault();
            state.flightSel = a.getAttribute('data-cs');
            renderFlightInfo();
            $('flightInfo').scrollIntoView({block: 'nearest', behavior: 'smooth'});
        } else if (e.target.closest('#flightInfoClose')) {
            state.flightSel = null;
            renderFlightInfo();
        }
    });

    function renderFlightInfo() {
        var el = $('flightInfo'), cs = state.flightSel;
        el.hidden = !cs;
        if (!cs) return;
        var rank = null, count = null;
        if (state.flights && state.flights.flights) {
            var fl = state.flights.flights;
            for (var i = 0; i < fl.length; i++) if (fl[i][0] === cs) { rank = i + 1; count = fl[i][1]; break; }
        }
        var rt = Lookup.route(cs, true);
        var body;
        if (rt && rt.from && rt.to) {
            body = '<div class="fi-route"><b>' + esc(aptCode(rt.from)) + '</b> ' + esc(rt.from.name) +
                (rt.from.country ? ', ' + esc(rt.from.country) : '') + '<br>→ <b>' + esc(aptCode(rt.to)) + '</b> ' +
                esc(rt.to.name) + (rt.to.country ? ', ' + esc(rt.to.country) : '') +
                ' <span class="muted">(' + fmt(gcKm(rt.from.lat, rt.from.lon, rt.to.lat, rt.to.lon)) + ' km, usual route)</span></div>';
        } else if (rt === undefined) {
            body = '<div class="muted">Looking up route…</div>';
        } else {
            body = '<div class="muted">' + (Lookup.isAirlineCallsign(cs) ? 'No route information for this flight.'
                : 'Not an airline flight number, so no route information.') + '</div>';
        }
        var title = esc(cs) + (rt && rt.iata && rt.iata !== cs ? ' <span class="muted">' + esc(rt.iata) + '</span>' : '');
        el.innerHTML = '<button class="fi-close" id="flightInfoClose" aria-label="Close">×</button>' +
            '<div class="fi-title">' + title + (rt && rt.airline && rt.airline.name ? ' · ' + esc(rt.airline.name) : '') + '</div>' +
            body +
            '<div class="fi-meta">' + (rank ? 'Seen ' + fmt(count) + ' times · rank ' + fmt(rank) + ' of ' +
                fmt(state.flights.flights.length) : '') + '</div>' +
            '<div class="ac-links">' + link('https://www.avdelphi.com/flight.html?callsign=' + cs, 'AvDelphi') +
            link('https://www.flightradar24.com/' + cs, 'Flightradar24') + '</div>';
    }

    // Re-render when a lookup finishes (debounced)
    var refreshTimer = null;
    Lookup.onUpdate(function () {
        if (refreshTimer) return;
        refreshTimer = setTimeout(function () {
            refreshTimer = null;
            renderTable();
            updateMap(state.aircraft);
            renderDetail();
            renderFlightInfo();
        }, 150);
    });

    function pollFlights() {
        getJSON('/spots/flight_db', 30000).then(function (db) {
            state.flights = db;
            renderFlights();
            setTimeout(pollFlights, POLL.flights);
        }).catch(function () { setTimeout(pollFlights, POLL.retry * 6); });
    }

    // ── Log ───────────────────────────────────────────────────────
    function loadLog() {
        $('log').textContent = 'Loading…';
        fetch('/spots/logfile', {cache: 'no-store'}).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.text();
        }).then(function (t) {
            // Group continuation lines with their timestamped entry, then show newest entry first
            var entries = [];
            t.split('\n').slice(-3000).forEach(function (l) {
                if (!l.length) return;
                if (/^\d{4}-\d{2}-\d{2} /.test(l) || !entries.length) entries.push(l);
                else entries[entries.length - 1] += '\n' + l;
            });
            $('log').textContent = entries.reverse().join('\n') || '(empty)';
            state.logLoaded = true;
        }).catch(function (e) {
            $('log').textContent = 'Could not load log: ' + e.message;
        });
    }
    $('btnLog').addEventListener('click', loadLog);

    // ── Tabs ──────────────────────────────────────────────────────
    document.querySelector('.tabs').addEventListener('click', function (e) {
        var btn = e.target.closest('.tab');
        if (!btn) return;
        var name = btn.getAttribute('data-tab');
        document.querySelectorAll('.tab').forEach(function (t) { t.classList.toggle('active', t === btn); });
        document.querySelectorAll('.tab-panel').forEach(function (p) {
            p.classList.toggle('active', p.id === 'tab-' + name);
        });
        if (name === 'log' && !state.logLoaded) loadLog();
        if (name === 'stats' && dfChart) dfChart.reflow();
    });

    $('optTrails').addEventListener('change', function () { updateMap(state.aircraft); });

    // Heatmap of flight corridors (heat.js), off by default
    var heat = window.SpotsHeat ? SpotsHeat.create({map: map, bar: $('heatBar'), colorFn: altColor, pageLink: true}) : null;
    $('optHeat').addEventListener('change', function () {
        if (!heat) return;
        if (this.checked) heat.enable(); else heat.disable();
        setTimeout(function () { map.invalidateSize(); }, 0);
    });

    // ── Start ─────────────────────────────────────────────────────
    Highcharts.setOptions({lang: {thousandsSep: ','}, accessibility: {enabled: false}});
    buildLegend();
    pollData();
    pollStats();
    pollFlights();
})();
