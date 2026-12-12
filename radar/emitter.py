#!/usr/bin/env python

from flask import Flask, request
import socket
import datetime
import json
import heatdata


__author__ = 'Wolfrax'

app = Flask(__name__)
cfg_server_address = 'localhost'
cfg_server_port = 5051


def get_msg(message):
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    except socket.error as msg:
        print "{} Sock err (1): {}".format(datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg)
        sock = None
        return None

    try:
        sock.connect((cfg_server_address, cfg_server_port))
    except socket.error as msg:
        print "{} Sock err (2): {}".format(datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg)
        sock = None
        return None

    data = []
    try:
        sock.sendall(message)
        while True:
            stream = sock.recv(1024)
            if not stream:
                break
            else:
                data.append(stream)
        data = ''.join(data)
    except socket.error as msg:
        print "{} Sock err (3): {}".format(datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg)
    finally:
        sock.close()
        return data


@app.route("/spots/data")
def spots_data():
    return app.response_class(get_msg("GET DATA STR"), content_type='application/json')


@app.route("/spots/statistics")
def spots_statistics():
    return app.response_class(get_msg("GET STATISTICS STR"), content_type='application/json')


@app.route("/spots/flight_db")
def spots_flight_db():
    return app.response_class(get_msg("GET FLIGHT_DB STR"), content_type='application/json')


@app.route("/spots/logfile")
def ws_log():
    with open('spots.log', 'r') as f:
        log = f.read()
    return log


TRACKS_DB = 'spots_tracks.db'   # written by tracker.py


def _json_or_error(fn):
    try:
        body, status = json.dumps(fn(), separators=(',', ':')), 200
    except heatdata.NoData as e:
        body, status = json.dumps({'error': str(e)}), 404
    except Exception as e:
        print "{} Heatmap err: {}".format(datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), e)
        body, status = json.dumps({'error': 'heatmap data unavailable'}), 500
    return app.response_class(body, status=status, content_type='application/json')


@app.route("/spots/heatmap")
def spots_heatmap():
    # ?days=7 (0 = all) &band=all|low|mid|high
    return _json_or_error(lambda: heatdata.heatmap(TRACKS_DB, request.args.get('days', 7, type=int),
                                                   request.args.get('band', 'all')))


@app.route("/spots/tracks")
def spots_tracks():
    # ?hours=24 (max 168) &band=all|low|mid|high
    return _json_or_error(lambda: heatdata.tracks(TRACKS_DB, request.args.get('hours', 24, type=int),
                                                  request.args.get('band', 'all')))


if __name__ == "__main__":
    print "Will listen on {}:{}".format(cfg_server_address, cfg_server_port)
    app.run(host='0.0.0.0', debug=True)
