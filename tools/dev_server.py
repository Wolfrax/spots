#!/usr/bin/env python3
"""
Local development server for the spots web client.

Serves ../client/ as static files and forwards /spots/* to the live
emitter on rpi3, so the UI can be developed against real data without
touching the Raspberry Pi.

    $ python3 tools/dev_server.py            # http://localhost:8099/
    $ python3 tools/dev_server.py --port 9000 --upstream http://192.168.1.52:8080
"""
import argparse
import http.server
import os
import urllib.error
import urllib.request

CLIENT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'client')


def make_handler(upstream):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=CLIENT_DIR, **kwargs)

        def do_GET(self):
            if self.path.startswith('/spots/'):
                return self._proxy()
            return super().do_GET()

        def _proxy(self):
            try:
                with urllib.request.urlopen(upstream + self.path, timeout=10) as r:
                    body = r.read()
                    self.send_response(r.status)
                    self.send_header('Content-Type', r.headers.get('Content-Type', 'application/json'))
            except urllib.error.HTTPError as e:
                body = e.read()
                self.send_response(e.code)
            except Exception as e:  # upstream down
                body = str(e).encode()
                self.send_response(502)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(body)

        def end_headers(self):
            self.send_header('Cache-Control', 'no-store')
            super().end_headers()

        def log_message(self, fmt, *args):
            pass

    return Handler


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=8099)
    ap.add_argument('--upstream', default='http://rpi3.local:8080')
    a = ap.parse_args()
    print('Serving {} on http://localhost:{}/ (proxy /spots -> {})'.format(CLIENT_DIR, a.port, a.upstream))
    http.server.ThreadingHTTPServer(('', a.port), make_handler(a.upstream)).serve_forever()
