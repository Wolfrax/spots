# spots - dump1090 in Python

An implementation to detect and decode Mode-S messages modulated on 1090MHz.
The implementation is implemented fully in Python (2.7.9), tested on raspberry pi 2 model B hardware using an 
RTL-SDR USB dongle.

Try [http://www.viltstigen.se/spots/spots](http://www.viltstigen.se/spots/spots) for live demo. 
No guarantee however that it is up and running.

![preamble](adsb-packet.png)

Focus is on using Python idioms and readability, not optimizations.
Other implementations in C are likely more efficient.

The implementation is multi-threaded:
* Tuner: sample the signal
* Squitter: decoded messages
* Radar: main application that displays messages
* Basic: fundamentals

It tries to be as complete and accurate as possible but with no guarantees of being correct.

The following message will be decoded:

* Short air-to-air surveillance (Downlink format: 0)
* Surveillance altitude reply (Downlink format: 4)
* Surveillande identity reply (Downlink format: 5)
* Long air-to-air surveillance (Downlink format: 16)
* ADS-B, Extended Squitter (Downlink format:17)
* Comm BDS altitude reply (Downlink format: 20)
* Comm BDS identity reply (Downlink format: 21)

Messages decoded are displayed either in a serialised format on standard output
or in a tabular format depending on preference. An inbuilt server is listening on port 5051 (configurable) and
enables a client to access decoded messages in json format.

Some statistics is collected, this data is also accessible through the server

## Dependencies

Spots uses [pyrtlsdr](https://github.com/roger-/pyrtlsdr) v0.2.0 to read samples. 
Use the installation description to install.

pyrtlsdr is wrapper for rtlsdr library, so this needs to be installed.

See the following references:

* http://sdr.osmocom.org/trac/wiki/rtl-sdr
* http://zr6aic.blogspot.se/2013/02/setting-up-my-raspberry-pi-as-sdr-server.html

The following worked for me

    $ sudo apt-get update
    $ sudo apt-get install cmake
    $ sudo apt-get install libusb-1.0-0.dev
    $ git clone git://git.osmocom.org/rtl-sdr.git
    $ cd rtl-sdr/
    $ mkdir build
    $ cd build
    $ cmake ../
    $ make
    $ sudo make install
    $ sudo ldconfig

Edit the blacklist
 
    $ sudo nano /etc/modprobe.d/raspi-blacklist.conf

Add these lines

    blacklist dvb_usb_rtl28xxu
    blacklist rtl2832
    blacklist rtl2830

Finally

    $ sudo cp ../rtl-sdr.rules /etc/udev/rules.d/
    $ pip install pyrtlsdr
    $ sudo shutdown -r 0


## References

As the implementation have no access to specifications the following implementations serves
as references for spots

* [dump1090 by antirez](https://github.com/antirez/dump1090), the original
* [dump1090 by Malcolm Robb](https://github.com/MalcolmRobb/dump1090), a fork of antirez
* [dump1090 by flighaware](https://github.com/flightaware/dump1090), another fork
* [java adsb at OpenSky](https://github.com/openskynetwork/java-adsb), a java implementation
* [ADS-B decoding guide](http://adsb-decode-guide.readthedocs.io/en/latest/index.html)
* [Software Defined Radio, lab at Berkley](http://inst.eecs.berkeley.edu/~ee123/sp15/lab/lab2/lab2-TimeDomain-SDR.html)

## Usage

Simply try

    $ python radar.py

## Configuration options

Configuration for spots is in `spots_config.json`. Follows json syntax with no error checks so be careful.

* verbose logging (true/false): writes messages to spots logfile
* check crc (true/false): whether to check crc (recommended) or not
* check phase (true/false): simple check if there is a phase shift and correction
* use metric (true/false): show values in metric system or not (altitude and velocity)
* apply bit error correction (true/false): whether to try to correct bit errors or not (CPU demanding if true)
* run as daemon (true/false): if true and read from file is true, do not terminate the program when file read is done 
* read from file (true/false): if true, read samples from a file rather than from the USB dongle
* file name (string): if "read from file" is true, this is the file to read from
* use text display (true/false): if true, show data in table format, if false show in serialised way
* max blip ttl (integer or float): how many seconds to keep an identified aircraft in the table display
* user latitude (float): your latitude position (not used)
* user longitude (float): and your longitude (not used)
* log file (string): The name of the log file
* log max bytes (integer): How many bytes to log before the log file is rotated
* log backup count (integer): How many roted log files to keep
* spots server address (localhost or ip-address): the address for the server
* spots server port (5051): the server port
* flight db name (string): name of database file to store flight counts, if the value is "" this function is skipped
* statistics file name (string): name of file to store statistics, which are read during start
* config file (string): name of file where personal email configuration data is stored, if the value is "" no emailing is done
* email recipient (string): name of email recipient, used when rare errors occur for notification. SMTP information is stored in the config file (above)

config file for SMTP info use the following syntax:
{
  "//": "CAUTION: Stored in plain text!",
  "SMTP_server":  "smtp.gmail.com",
  "SMTP_port": 587,
  "MAIL_username": "mats.melander@gmail.com",
  "MAIL_pw": "YourSercretPassword"
}

## Client/Server

Deployment on the Raspberry Pis (configuration files live in the separate RPi repository and are symlinked into `/etc`):

* rpi3 runs two systemd services: `adsb_radar` (`radar.py`, as root, needs the USB dongle) and `adsb_emitter`
  (Flask through Gunicorn, `gunicorn -b :8080 emitter:app` in `radar/`)
* rpi3 nginx serves the static web client from `client/` and proxies `/spots/` to the emitter on port 8080,
  so `http://rpi3.local/` works on the LAN
* rpi1 (the public nginx) forwards `https://www.viltstigen.se/adsb/` to rpi3 nginx and `/spots/*` to the emitter
* rpi3 also runs `adsb_tracker` (`radar/tracker.py`, Python 3): it polls the radar once a second and stores every
  new aircraft position in `radar/spots_tracks.db` (SQLite) as raw positions (kept 90 days) and as a density grid
  per day and altitude band (kept forever), for heatmaps of flight corridors. Log: `radar/spots_tracker.log`

The flask application communicates with the radar application (that listen on port 5051) through a simple text
protocol, see files `emitter.py` and `server.py`. Endpoints: `/spots/data`, `/spots/statistics`, `/spots/flight_db`
and `/spots/logfile`, plus two that read the tracker database through `radar/heatdata.py`:
`/spots/heatmap?days=7&band=all` (density grid; `days=0` for all, `band` is `all`, `low` below 3,000 m,
`mid` 3,000–8,000 m or `high` above 8,000 m) and `/spots/tracks?hours=24&band=all` (recent tracks, at most 168 hours). After changing `emitter.py`, restart it with `sudo systemctl restart adsb_emitter`.

The web client is a single static page, `client/index.html` (with `app.js` and `app.css`): a live Leaflet/OpenStreetMap
map with aircraft, trails and range rings, a sortable aircraft table, receiver statistics, flight counts and the log.
Aircraft type, registration, airline, usual route and a photo are looked up from the browser (`client/lookup.js`)
using [adsbdb.com](https://www.adsbdb.com/) and [Planespotters.net](https://www.planespotters.net/) (free, no key);
results are cached in the browser's localStorage (aircraft and photos 30 days, routes 1 day).
A heatmap of flight corridors (`client/heat.js`, Leaflet.heat) can be switched on in the live map (off by default)
and has its own full-screen page, `client/heatmap.html`: density or individual tracks, by period and altitude band.
Public URL: `https://www.viltstigen.se/adsb/`.

To work on the client locally against live data, run `python3 tools/dev_server.py` and open `http://localhost:8099/`:
it serves `client/` and forwards `/spots/*` to the emitter on rpi3. With `--tracks-db <file>` it answers the heatmap
endpoints from a local copy of the tracker database instead. Deploy with `git pull` on rpi3 (static files, no restart).

![spots web client](spots.png)

## What's next?

There are probably inconsistencies, bugs, optimizations, documentation etc etc to make.
If you find something, let me know but be aware that this is a leisure thing for me.
