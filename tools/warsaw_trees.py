#!/usr/bin/env python3
"""Converts Poland's 3D tree models of Warsaw into the small files in trees/warsaw/.

Source: "Modele 3D drzew" (LoD1, 2023), Główny Urząd Geodezji i Kartografii, CC BY 4.0.
The source is one 8.6 GB zip file. It is read in pieces over the network and never stored.
Finished sheets are kept in the work folder, so an interrupted run continues where it stopped.

    python3 tools/warsaw_trees.py WORK_FOLDER

Output: one file per cell of 0.01 degrees latitude by 0.015 degrees longitude, named
ROW_COLUMN.bin (row = latitude / 0.01, column = longitude / 0.015, rounded down).
Each tree is a little-endian 32-bit number:
    bits 0-11   position in the cell from west to east (0-4095)
    bits 12-23  position in the cell from south to north (0-4095)
    bits 24-31  height in steps of 0.2 m
"""
import json
import math
import re
import struct
import sys
import time
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

URL = 'https://opendata.geoportal.gov.pl/InneDane/Drzewa3D/LOD1/2023/14/1465.zip'
OUT = Path(__file__).resolve().parent.parent / 'trees' / 'warsaw'
CELL_LAT, CELL_LNG = 0.01, 0.015
DOWNLOADS = 6  # at the same time; the server is slow, so this takes about two hours

# Each tree is two objects, trunk and crown. The trunk starts with its base, a ring of 11 points.
OBJECT = re.compile(rb'<veg:height[^>]*>([\d.]+)</veg:height>.*?<gml:posList[^>]*>([^<]+)<', re.S)
OBJECT_END = b'</core:cityObjectMember>'


def open_range(start, end=''):
    return urllib.request.urlopen(urllib.request.Request(URL, headers={'Range': f'bytes={start}-{end}'}), timeout=60)


def list_sheets():
    """Reads the zip file's table of contents: [(name, packed size, start)]"""
    with urllib.request.urlopen(urllib.request.Request(URL, method='HEAD'), timeout=60) as r:
        total = int(r.headers['Content-Length'])
    tail = open_range(total - 65536).read()
    at = tail.rfind(b'PK\x06\x06')
    size, offset = struct.unpack('<QQ', tail[at + 40:at + 56])
    table = open_range(offset, offset + size - 1).read()
    sheets, i = [], 0
    while table[i:i + 4] == b'PK\x01\x02':
        packed, raw, name_len, extra_len, comment_len = struct.unpack('<IIHHH', table[i + 20:i + 34])
        start, = struct.unpack('<I', table[i + 42:i + 46])
        name = table[i + 46:i + 46 + name_len].decode()
        extra = table[i + 46 + name_len:i + 46 + name_len + extra_len]
        while extra:  # sizes over 4 GB are stored here
            kind, length = struct.unpack('<HH', extra[:4])
            if kind == 1:
                big = list(struct.unpack(f'<{length // 8}Q', extra[4:4 + length // 8 * 8]))
                if raw == 0xffffffff: raw = big.pop(0)
                if packed == 0xffffffff: packed = big.pop(0)
                if start == 0xffffffff: start = big.pop(0)
            extra = extra[4 + length:]
        if name.endswith('.gml'):
            sheets.append((name, packed, start))
        i += 46 + name_len + extra_len + comment_len
    return sheets


def read_sheet(sheet, work):
    """Returns the sheet's trees as [[x, y, height]] in EPSG:2180, from the work folder if done before"""
    name, packed, start = sheet
    done = Path(work) / (Path(name).stem + '.json')
    if done.exists():
        return json.loads(done.read_text())
    for attempt in range(4):
        try:
            trees, objects = [], 0
            with open_range(start, start + packed + 1000) as r:
                head = r.read(30)
                name_len, extra_len = struct.unpack('<HH', head[26:30])
                r.read(name_len + extra_len)
                unzip, rest = zlib.decompressobj(-15), b''
                while not unzip.eof:
                    chunk = r.read(1 << 18)
                    if not chunk:
                        raise OSError('connection ended early')
                    parts = (rest + unzip.decompress(chunk)).split(OBJECT_END)
                    rest = parts.pop()
                    for part in parts:
                        height, points = OBJECT.search(part).groups()
                        numbers = points.split()
                        objects += 1
                        if len(numbers) == 33:
                            ring = [float(v) for v in numbers[:30]]
                            trees.append([round(sum(ring[0::3]) / 10, 1), round(sum(ring[1::3]) / 10, 1), float(height)])
            if objects != 2 * len(trees):
                raise ValueError(f'{name}: {objects} objects but {len(trees)} trunks')
            done.write_text(json.dumps(trees))
            return trees
        except OSError:
            if attempt == 3:
                raise
            time.sleep(5 * (attempt + 1))


def to_lat_lng(x, y):
    """EPSG:2180 (transverse Mercator, GRS80) to degrees"""
    a, f, k = 6378137.0, 1 / 298.257222101, 0.9993
    n = f / (2 - f)
    radius = a / (1 + n) * (1 + n ** 2 / 4 + n ** 4 / 64)
    xi, eta = (y + 5300000) / (k * radius), (x - 500000) / (k * radius)
    beta = [n / 2 - 2 / 3 * n ** 2 + 37 / 96 * n ** 3, n ** 2 / 48 + n ** 3 / 15, 17 / 480 * n ** 3]
    delta = [2 * n - 2 / 3 * n ** 2 - 2 * n ** 3, 7 / 3 * n ** 2 - 8 / 5 * n ** 3, 56 / 15 * n ** 3]
    xi_, eta_ = xi, eta
    for j, b in enumerate(beta, 1):
        xi_ -= b * math.sin(2 * j * xi) * math.cosh(2 * j * eta)
        eta_ -= b * math.cos(2 * j * xi) * math.sinh(2 * j * eta)
    chi = math.asin(math.sin(xi_) / math.cosh(eta_))
    lat = chi + sum(d * math.sin(2 * j * chi) for j, d in enumerate(delta, 1))
    return math.degrees(lat), 19 + math.degrees(math.atan2(math.sinh(eta_), math.cos(xi_)))


def main(work):
    Path(work).mkdir(parents=True, exist_ok=True)
    sheets = list_sheets()
    trees, started = set(), time.time()
    with ThreadPoolExecutor(DOWNLOADS) as pool:
        for i, job in enumerate(as_completed([pool.submit(read_sheet, s, work) for s in sheets]), 1):
            trees.update(map(tuple, job.result()))  # a set, in case sheets overlap
            print(f'{i}/{len(sheets)} sheets, {len(trees)} trees, {time.time() - started:.0f} s', flush=True)

    cells = {}
    for x, y, height in trees:
        lat, lng = to_lat_lng(x, y)
        row, col = math.floor(lat / CELL_LAT), math.floor(lng / CELL_LNG)
        east = min(4095, int((lng / CELL_LNG - col) * 4096))
        north = min(4095, int((lat / CELL_LAT - row) * 4096))
        cells.setdefault((row, col), []).append(east | north << 12 | min(255, round(height * 5)) << 24)
    OUT.mkdir(parents=True, exist_ok=True)
    for (row, col), values in cells.items():
        (OUT / f'{row}_{col}.bin').write_bytes(struct.pack(f'<{len(values)}I', *sorted(values)))
    print(f'{len(trees)} trees in {len(cells)} files, {4 * len(trees) / 1e6:.1f} MB')


if __name__ == '__main__':
    main(sys.argv[1])
