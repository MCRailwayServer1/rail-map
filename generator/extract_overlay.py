#!/usr/bin/env python3
"""Extract MTR4 stations/routes/rails (with underground/elevated depth), Create tracks, and FTB Chunks."""
import argparse
import glob
import gzip
import json
import os
import re
import struct
import time


def mp_decode(b: bytes):
    pos = 0
    def read():
        nonlocal pos
        t = b[pos]; pos += 1
        if t <= 0x7f: return t
        if t >= 0xe0: return t - 256
        if 0x80 <= t <= 0x8f: return {read(): read() for _ in range(t & 0xf)}
        if 0x90 <= t <= 0x9f: return [read() for _ in range(t & 0xf)]
        if 0xa0 <= t <= 0xbf: n = t & 0x1f; s = b[pos:pos+n].decode("utf-8", "replace"); pos += n; return s
        if t == 0xc0: return None
        if t == 0xc2: return False
        if t == 0xc3: return True
        if t == 0xcc: v = b[pos]; pos += 1; return v
        if t == 0xcd: v = struct.unpack_from(">H", b, pos)[0]; pos += 2; return v
        if t == 0xce: v = struct.unpack_from(">I", b, pos)[0]; pos += 4; return v
        if t == 0xcf: v = struct.unpack_from(">Q", b, pos)[0]; pos += 8; return v
        if t == 0xd0: v = struct.unpack_from(">b", b, pos)[0]; pos += 1; return v
        if t == 0xd1: v = struct.unpack_from(">h", b, pos)[0]; pos += 2; return v
        if t == 0xd2: v = struct.unpack_from(">i", b, pos)[0]; pos += 4; return v
        if t == 0xd3: v = struct.unpack_from(">q", b, pos)[0]; pos += 8; return v
        if t == 0xd9: n = b[pos]; pos += 1; s = b[pos:pos+n].decode("utf-8", "replace"); pos += n; return s
        if t == 0xda: n = struct.unpack_from(">H", b, pos)[0]; pos += 2; s = b[pos:pos+n].decode("utf-8", "replace"); pos += n; return s
        if t == 0xdc: n = struct.unpack_from(">H", b, pos)[0]; pos += 2; return [read() for _ in range(n)]
        if t == 0xde: n = struct.unpack_from(">H", b, pos)[0]; pos += 2; return {read(): read() for _ in range(n)}
        if t == 0xca: v = struct.unpack_from(">f", b, pos)[0]; pos += 4; return v
        if t == 0xcb: v = struct.unpack_from(">d", b, pos)[0]; pos += 8; return v
        raise ValueError(f"Unsupported msgpack tag {hex(t)}")
    return read()


def parse_nbt(buf: bytes):
    pos = 0
    def u8():
        nonlocal pos; v = buf[pos]; pos += 1; return v
    def read_str():
        nonlocal pos
        n = struct.unpack_from(">H", buf, pos)[0]; pos += 2
        s = buf[pos:pos+n].decode("utf-8", "replace"); pos += n
        return s
    def read_payload(t):
        nonlocal pos
        if t == 1: v = struct.unpack_from(">b", buf, pos)[0]; pos += 1; return v
        if t == 2: v = struct.unpack_from(">h", buf, pos)[0]; pos += 2; return v
        if t == 3: v = struct.unpack_from(">i", buf, pos)[0]; pos += 4; return v
        if t == 4: v = struct.unpack_from(">q", buf, pos)[0]; pos += 8; return v
        if t == 5: v = struct.unpack_from(">f", buf, pos)[0]; pos += 4; return v
        if t == 6: v = struct.unpack_from(">d", buf, pos)[0]; pos += 8; return v
        if t == 7: n = struct.unpack_from(">i", buf, pos)[0]; pos += 4; b = buf[pos:pos+n]; pos += n; return b
        if t == 8: return read_str()
        if t == 9:
            et = u8(); n = struct.unpack_from(">i", buf, pos)[0]; pos += 4
            return [read_payload(et) for _ in range(n)]
        if t == 10:
            d = {}
            while True:
                ct = u8()
                if ct == 0: break
                k = read_str(); d[k] = read_payload(ct)
            return d
        if t == 11:
            n = struct.unpack_from(">i", buf, pos)[0]; pos += 4
            a = struct.unpack_from(f">{n}i", buf, pos); pos += 4 * n; return a
        if t == 12:
            n = struct.unpack_from(">i", buf, pos)[0]; pos += 4
            a = struct.unpack_from(f">{n}q", buf, pos); pos += 8 * n; return a
        raise ValueError(f"Unknown NBT tag {t}")
    assert u8() == 10
    _ = read_str()
    return read_payload(10)


class HeightmapCache:
    def __init__(self, hm_dir: str):
        self.hm_dir = hm_dir
        self._cache = {}

    def surface_y(self, wx: float, wz: float):
        rx = int(wx) >> 9
        rz = int(wz) >> 9
        key = (rx, rz)
        hm = self._cache.get(key)
        if hm is None:
            p = os.path.join(self.hm_dir, f"r.{rx}.{rz}.bin")
            if os.path.exists(p):
                hm = struct.unpack("<4096h", open(p, "rb").read())
            else:
                hm = False
            self._cache[key] = hm
        if hm is False:
            return None
        gx = min(63, max(0, (int(wx) - rx * 512) >> 3))
        gz = min(63, max(0, (int(wz) - rz * 512) >> 3))
        v = hm[gz * 64 + gx]
        return None if v == -999 else v


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--world", required=True)
    ap.add_argument("--cache", required=True)
    ap.add_argument("--output", required=True)
    args = ap.parse_args()

    t0 = time.monotonic()
    hm_cache = HeightmapCache(os.path.join(args.cache, "hm"))
    mtr_base = os.path.join(args.world, "mtr/minecraft/overworld")

    # 1. MTR Stations
    stations = []
    st_dir = os.path.join(mtr_base, "stations")
    if os.path.isdir(st_dir):
        for r, _, fs in os.walk(st_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    p1, p2 = d.get("position1", {}), d.get("position2", {})
                    x1, x2 = min(p1.get("x", 0), p2.get("x", 0)), max(p1.get("x", 0), p2.get("x", 0))
                    z1, z2 = min(p1.get("z", 0), p2.get("z", 0)), max(p1.get("z", 0), p2.get("z", 0))
                    stations.append({
                        "name": d.get("name", ""),
                        "cx": (x1 + x2) // 2,
                        "cz": (z1 + z2) // 2,
                        "x1": x1, "x2": x2, "z1": z1, "z2": z2,
                        "color": f"#{(d.get('color', 0) & 0xFFFFFF):06x}",
                    })
                except Exception:
                    pass
    stations.sort(key=lambda s: s["name"])

    # 2. MTR Platforms & Routes
    platforms = {}
    pf_dir = os.path.join(mtr_base, "platforms")
    if os.path.isdir(pf_dir):
        for r, _, fs in os.walk(pf_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    p1, p2 = d.get("position1", {}), d.get("position2", {})
                    platforms[d["id"]] = [
                        (p1.get("x", 0) + p2.get("x", 0)) // 2,
                        (p1.get("z", 0) + p2.get("z", 0)) // 2,
                    ]
                except Exception:
                    pass

    routes = []
    rt_dir = os.path.join(mtr_base, "routes")
    if os.path.isdir(rt_dir):
        for r, _, fs in os.walk(rt_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    if d.get("hidden"):
                        continue
                    pts = [platforms[pd["platformId"]] for pd in d.get("routePlatformData", []) if pd.get("platformId") in platforms]
                    if len(pts) >= 2:
                        routes.append({
                            "name": d.get("name", ""),
                            "number": d.get("routeNumber", ""),
                            "color": f"#{(d.get('color', 0) & 0xFFFFFF):06x}",
                            "pts": pts,
                        })
                except Exception:
                    pass

    # 3. MTR Rails (with depth classification: 0=surface, 1=underground, 2=elevated)
    mtr_rails = []
    depth_counts = {"surface": 0, "underground": 0, "elevated": 0}
    rl_dir = os.path.join(mtr_base, "rails")
    if os.path.isdir(rl_dir):
        for r, _, fs in os.walk(rl_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    p1, p2 = d.get("position1", {}), d.get("position2", {})
                    x1, y1, z1 = int(p1.get("x", 0)), int(p1.get("y", 0)), int(p1.get("z", 0))
                    x2, y2, z2 = int(p2.get("x", 0)), int(p2.get("y", 0)), int(p2.get("z", 0))
                    mx, my, mz = (x1 + x2) * 0.5, (y1 + y2) * 0.5, (z1 + z2) * 0.5
                    sy = hm_cache.surface_y(mx, mz)
                    if sy is None:
                        cls = 0
                    elif my < sy - 3:
                        cls = 1
                    elif my > sy + 5:
                        cls = 2
                    else:
                        cls = 0
                    depth_counts["surface" if cls == 0 else ("underground" if cls == 1 else "elevated")] += 1
                    mtr_rails.append([x1, z1, x2, z2, cls, int(my)])
                except Exception:
                    pass

    # 4. Create Tracks (world/data/create_tracks.dat)
    # Note: Create TrackNodeLocation stores X, Y, Z in half-block units (real_coord = value / 2.0)
    create_rails = []
    ct_path = os.path.join(args.world, "data/create_tracks.dat")
    if os.path.exists(ct_path):
        try:
            nbt = parse_nbt(gzip.open(ct_path, "rb").read())
            data = nbt.get("data", {})
            dim_pal = data.get("DimensionPalette", [])
            ow_idx = 0
            for idx, entry in enumerate(dim_pal):
                if isinstance(entry, dict) and entry.get("Id") == "minecraft:overworld":
                    ow_idx = idx
                    break
                elif entry == "minecraft:overworld":
                    ow_idx = idx
                    break

            def classify_depth(mx, my, mz):
                sy = hm_cache.surface_y(mx, mz)
                if sy is None:
                    return 0
                if my < sy - 3:
                    return 1
                if my > sy + 5:
                    return 2
                return 0

            def tessellate_create_curve(ed, fallback_p1, fallback_p2):
                starts = ed.get("Starts")
                axes = ed.get("Axes")
                if not starts or not axes or len(starts) < 2 or len(axes) < 2:
                    return [fallback_p1, fallback_p2]
                p0 = starts[0].get("V")
                p3 = starts[1].get("V")
                a0 = axes[0].get("V")
                a1 = axes[1].get("V")
                if not (p0 and p3 and a0 and a1):
                    return [fallback_p1, fallback_p2]
                dx = p3[0] - p0[0]
                dy = p3[1] - p0[1]
                dz = p3[2] - p0[2]
                dist = (dx * dx + dy * dy + dz * dz) ** 0.5
                if dist < 2.0:
                    return [(p0[0], p0[1], p0[2]), (p3[0], p3[1], p3[2])]
                # Create BezierConnection handle length (~0.5 * dist or ray-intersection clamped)
                h = dist * 0.42
                p1 = (p0[0] + a0[0] * h, p0[1] + a0[1] * h, p0[2] + a0[2] * h)
                p2 = (p3[0] + a1[0] * h, p3[1] + a1[1] * h, p3[2] + a1[2] * h)
                steps = max(4, min(16, int(dist / 6)))
                pts = []
                for s in range(steps + 1):
                    t = s / steps
                    mt = 1.0 - t
                    b0 = mt * mt * mt
                    b1 = 3 * mt * mt * t
                    b2 = 3 * mt * t * t
                    b3 = t * t * t
                    pts.append((
                        b0 * p0[0] + b1 * p1[0] + b2 * p2[0] + b3 * p3[0],
                        b0 * p0[1] + b1 * p1[1] + b2 * p2[1] + b3 * p3[1],
                        b0 * p0[2] + b1 * p1[2] + b2 * p2[2] + b3 * p3[2],
                    ))
                return pts

            for g in data.get("RailGraphs", []):
                nodes = g.get("Nodes", [])
                coords = []
                in_ow = []
                for n in nodes:
                    loc = n.get("Location", {})
                    in_ow.append(loc.get("D", ow_idx) == ow_idx)
                    coords.append((
                        loc.get("X", 0) * 0.5,
                        loc.get("Y", 0) * 0.5,
                        loc.get("Z", 0) * 0.5,
                    ))
                for i, n in enumerate(nodes):
                    if not in_ow[i]:
                        continue
                    c1 = coords[i]
                    for c in n.get("Connections", []):
                        to = c.get("To", -1)
                        if 0 <= to < len(coords) and to > i and in_ow[to]:
                            c2 = coords[to]
                            ed = c.get("EdgeData", {})
                            pts = tessellate_create_curve(ed, c1, c2)
                            for k in range(len(pts) - 1):
                                ax, ay, az = pts[k]
                                bx, by, bz = pts[k + 1]
                                cls = classify_depth((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5)
                                create_rails.append([round(ax, 1), round(az, 1), round(bx, 1), round(bz, 1), cls])
        except Exception as e:
            print(f"[extract_overlay] Warning reading create_tracks.dat: {e}", flush=True)

    # 5. FTB Chunks claims
    ftb_claims = []
    ftb_dir = os.path.join(args.world, "ftbchunks")
    if os.path.isdir(ftb_dir):
        for p in sorted(glob.glob(os.path.join(ftb_dir, "*.snbt"))):
            txt = open(p, encoding="utf-8", errors="ignore").read()
            om = re.search(r'"minecraft:overworld"\s*:\s*\[(.*?)\]', txt, re.S)
            if not om:
                continue
            for cm in re.finditer(r"x:\s*(-?\d+).*?z:\s*(-?\d+)", om.group(1)):
                ftb_claims.append([int(cm.group(1)), int(cm.group(2))])

    out_dir = os.path.join(args.output, "data")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "overlay.json")
    payload = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "stations": stations,
        "routes": routes,
        "mtrRails": mtr_rails,
        "depthCounts": depth_counts,
        "createRails": create_rails,
        "ftbClaims": ftb_claims,
    }
    with open(out_path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(out_path + ".tmp", out_path)
    dt = time.monotonic() - t0
    print(
        f"[extract_overlay] Done in {dt:.2f}s -> stations={len(stations)}, routes={len(routes)}, "
        f"mtrRails={len(mtr_rails)} ({depth_counts}), createRails={len(create_rails)}, ftb={len(ftb_claims)}",
        flush=True,
    )


if __name__ == "__main__":
    main()
