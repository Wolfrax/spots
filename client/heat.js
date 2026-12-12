/*
 * Spots – heatmap of flight corridors (shared by index.html and heatmap.html).
 *
 * Data from the tracker database through the emitter:
 *   /spots/heatmap?days=7&band=all   density grid (cells with the number of aircraft passes)
 *   /spots/tracks?hours=24&band=all  recent flight tracks
 *
 *   var heat = SpotsHeat.create({map: leafletMap, bar: element, colorFn: altitude -> css colour});
 *   heat.enable(); heat.disable();
 *
 * Needs Leaflet and the Leaflet.heat plugin.
 */
window.SpotsHeat = (function () {
    'use strict';

    var REFRESH_MS = 5 * 60000;
    var GRADIENT = {0.15: '#93c5fd', 0.35: '#2563eb', 0.6: '#7c3aed', 0.8: '#db2777', 1.0: '#dc2626'};
    var AIRPORTS = [
        ['CPH', 'Copenhagen', 55.6180, 12.6560], ['MMX', 'Malmö', 55.5363, 13.3762],
        ['AGH', 'Ängelholm', 56.2961, 12.8471], ['KID', 'Kristianstad', 55.9217, 14.0855],
        ['HAD', 'Halmstad', 56.6911, 12.8202], ['RNN', 'Bornholm', 55.0633, 14.7596],
        ['RKE', 'Roskilde', 55.5856, 12.1314], ['VXO', 'Växjö', 56.9291, 14.7280]
    ];
    var PERIODS = [['1', '24 h'], ['7', '7 days'], ['30', '30 days'], ['0', 'All']];
    var BANDS = [['all', 'All altitudes'], ['low', 'Below 3,000 m (approaches)'],
        ['mid', '3,000–8,000 m (climb, descent)'], ['high', 'Above 8,000 m (cruise)']];

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
        });
    }

    function fmt(n) { return (n || 0).toLocaleString('en-US'); }

    function day(ts) {
        return new Date(ts * 1000).toLocaleDateString('en-GB', {day: 'numeric', month: 'short', year: 'numeric'});
    }

    function pills(name, items, value) {
        return '<div class="pill-group" data-name="' + name + '">' + items.map(function (it) {
            return '<button type="button" class="pill' + (it[0] === value ? ' active' : '') + '" data-value="' +
                it[0] + '">' + it[1] + '</button>';
        }).join('') + '</div>';
    }

    function create(opts) {
        var map = opts.map, bar = opts.bar;
        var colorFn = opts.colorFn || function () { return '#2563eb'; };
        var st = {period: '7', band: 'all', mode: 'density', on: false, timer: null, req: 0, cell: 0.005};
        var heatLayer = null;
        var renderer = L.canvas({padding: 0.5});
        var trackLayer = L.layerGroup();
        var airportLayer = L.layerGroup();

        AIRPORTS.forEach(function (a) {
            L.circleMarker([a[2], a[3]], {radius: 4, color: '#0f172a', weight: 1.5, fillColor: '#fff', fillOpacity: 1})
                .bindTooltip(a[0], {permanent: true, direction: 'right', offset: [5, 0], className: 'airport-label'})
                .bindPopup('<b>' + a[0] + '</b> ' + esc(a[1]))
                .addTo(airportLayer);
        });

        bar.innerHTML =
            '<div class="heat-controls">' +
            '<span class="heat-label">Period</span>' + pills('period', PERIODS, st.period) +
            '<span class="heat-label">Altitude</span><select class="heat-band">' + BANDS.map(function (b) {
                return '<option value="' + b[0] + '">' + b[1] + '</option>';
            }).join('') + '</select>' +
            '<span class="heat-label">Show</span>' +
            pills('mode', [['density', 'Density'], ['tracks', 'Tracks']], st.mode) +
            (opts.pageLink ? '<a class="heat-page" href="heatmap.html">Full-screen heatmap ↗</a>' : '') +
            '</div>' +
            '<div class="heat-status"><span class="heat-legend"><span>fewer</span><span class="heat-scale"></span>' +
            '<span>more passes</span></span><span class="heat-info">Loading…</span></div>';

        var info = bar.querySelector('.heat-info');
        var legend = bar.querySelector('.heat-legend');
        legend.querySelector('.heat-scale').style.background = 'linear-gradient(90deg,' +
            Object.keys(GRADIENT).sort(function (a, b) { return a - b; })     // "1" would otherwise come first
                .map(function (k) { return GRADIENT[k] + ' ' + (k * 100) + '%'; }).join(',') + ')';

        function syncPills() {
            bar.querySelectorAll('.pill-group').forEach(function (g) {
                var v = st[g.getAttribute('data-name')];
                g.querySelectorAll('.pill').forEach(function (p) {
                    var val = p.getAttribute('data-value');
                    p.classList.toggle('active', val === v);
                    // Tracks are kept for 90 days but drawn for at most 7 days
                    var off = g.getAttribute('data-name') === 'period' && st.mode === 'tracks' && (val === '30' || val === '0');
                    p.disabled = off;
                    p.title = off ? 'Tracks can be shown for up to 7 days' : '';
                });
            });
            legend.style.visibility = st.mode === 'density' ? 'visible' : 'hidden';
        }

        bar.addEventListener('click', function (e) {
            var p = e.target.closest('.pill');
            if (!p || p.disabled) return;
            var name = p.parentNode.getAttribute('data-name');
            st[name] = p.getAttribute('data-value');
            if (st.mode === 'tracks' && (st.period === '30' || st.period === '0')) st.period = '7';
            syncPills();
            load();
        });
        bar.querySelector('.heat-band').addEventListener('change', function () {
            st.band = this.value;
            load();
        });

        function fitRadius() {
            if (!heatLayer) return;
            var c = map.getCenter();
            var px = Math.abs(map.latLngToContainerPoint([c.lat + st.cell, c.lng]).y - map.latLngToContainerPoint(c).y);
            var r = Math.max(3, Math.min(28, px * 1.1));
            heatLayer.setOptions({radius: r, blur: r * 1.3});
        }
        map.on('zoomend', fitRadius);

        function clear() {
            if (heatLayer) { map.removeLayer(heatLayer); heatLayer = null; }
            trackLayer.clearLayers();
        }

        function setInfo(text) { info.innerHTML = text; }

        function since(d) {
            return d.started ? 'collecting since ' + day(d.started) : '';
        }

        function drawDensity(d) {
            clear();
            st.cell = d.cell || 0.005;
            var max = Math.log(1 + (d.max || 1));
            var pts = d.cells.map(function (c) { return [c[0], c[1], Math.log(1 + c[2]) / max]; });
            heatLayer = L.heatLayer(pts, {max: 1, minOpacity: 0.3, gradient: GRADIENT, radius: 6, blur: 8});
            heatLayer.addTo(map);
            fitRadius();
            var note = d.total_positions < 20000
                ? ' · still collecting: corridors get clearer over the coming weeks' : '';
            setInfo(fmt(d.positions) + ' positions, ' + fmt(d.cells.length) + ' cells · ' + since(d) + note);
        }

        function drawTracks(d) {
            clear();
            d.tracks.forEach(function (t) {
                var alts = t.pts.map(function (p) { return p[2]; }).filter(function (a) { return a !== null; });
                var mean = alts.length ? alts.reduce(function (s, a) { return s + a; }, 0) / alts.length : null;
                L.polyline(t.pts.map(function (p) { return [p[0], p[1]]; }), {
                    renderer: renderer, color: colorFn(mean), weight: 1.6, opacity: 0.5, interactive: false
                }).addTo(trackLayer);
            });
            d.points.forEach(function (p) {
                L.circleMarker([p[0], p[1]], {renderer: renderer, radius: 1.5, stroke: false, fillColor: colorFn(p[2]),
                    fillOpacity: 0.6, interactive: false}).addTo(trackLayer);
            });
            setInfo(fmt(d.tracks.length) + ' tracks, ' + fmt(d.positions) + ' positions in the last ' +
                (d.hours > 24 ? Math.round(d.hours / 24) + ' days' : d.hours + ' h') + ' · coloured by altitude · ' + since(d));
        }

        function load() {
            if (!st.on) return;
            var req = ++st.req;
            var url = st.mode === 'density'
                ? '/spots/heatmap?days=' + st.period + '&band=' + st.band
                : '/spots/tracks?hours=' + (st.period === '1' ? 24 : 168) + '&band=' + st.band;
            setInfo('Loading…');
            fetch(url, {cache: 'no-store'}).then(function (r) {
                return r.json().then(function (j) {
                    if (!r.ok) throw new Error(r.status === 404 ? 'No positions collected yet.' : (j.error || 'HTTP ' + r.status));
                    return j;
                });
            }).then(function (d) {
                if (req !== st.req || !st.on) return;          // a newer request or switched off
                if (st.mode === 'density') drawDensity(d); else drawTracks(d);
            }).catch(function (e) {
                if (req !== st.req) return;
                clear();
                setInfo('<span class="heat-error">' + esc(e.message || 'Heatmap data unavailable.') + '</span>');
            });
        }

        syncPills();

        return {
            enable: function () {
                if (st.on) return;
                st.on = true;
                bar.hidden = false;
                trackLayer.addTo(map);
                airportLayer.addTo(map);
                load();
                st.timer = setInterval(load, REFRESH_MS);
            },
            disable: function () {
                st.on = false;
                st.req++;
                bar.hidden = true;
                clear();
                map.removeLayer(trackLayer);
                map.removeLayer(airportLayer);
                clearInterval(st.timer);
            },
            isOn: function () { return st.on; }
        };
    }

    return {create: create};
})();
