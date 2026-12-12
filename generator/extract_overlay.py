#!/usr/bin/env python3
"""Extract MTR4 (curved rails + depth + stations + routes + inter-station track distances),
Create (curved tracks + depth + stations + inter-station track distances), and FTB Chunks."""
import argparse
import glob
import gzip
import heapq
import json
import math
import os
import re
import struct
import time

# MTR4 org.mtr.core.tool.Angle (clockwise from +X = East, +Z = South)
MTR_ANGLE_DEG = {
    "E": 0.0, "SEE": 22.5, "SE": 45.0, "SSE": 67.5,
    "S": 90.0, "SSW": 112.5, "SW": 135.0, "SWW": 157.5,
    "W": 180.0, "NWW": 202.5, "NW": 225.0, "NNW": 247.5,
    "N": 270.0, "NNE": 292.5, "NE": 315.0, "NEE": 337.5,
}
MTR_ANGLE_VEC = {
    k: (math.cos(math.radians(deg)), math.sin(math.radians(deg)))
    for k, deg in MTR_ANGLE_DEG.items()
}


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
        rx = int(math.floor(wx)) >> 9
        rz = int(math.floor(wz)) >> 9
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
        gx = min(63, max(0, (int(math.floor(wx)) - rx * 512) >> 3))
        gz = min(63, max(0, (int(math.floor(wz)) - rz * 512) >> 3))
        v = hm[gz * 64 + gx]
        return None if v == -999 else v

    def classify_depth(self, mx: float, my: float, mz: float) -> int:
        sy = self.surface_y(mx, mz)
        if sy is None:
            return 0
        if my < sy - 3:
            return 1  # underground
        if my > sy + 5:
            return 2  # elevated
        return 0  # surface


def tessellate_mtr_rail(x1, y1, z1, ang1, x2, y2, z2, ang2, shape):
    """Tessellate an MTR4 rail segment into smooth (x, y, z) points + total arc length.

    Uses MTR4's exact tangent + circular-arc geometry for single-bend turns,
    cubic Hermite/Bezier for S-curves/TWO_RADII, and straight line when collinear.
    """
    # Center of block (+0.5)
    p1x, p1z = x1 + 0.5, z1 + 0.5
    p2x, p2z = x2 + 0.5, z2 + 0.5
    dx, dz = p2x - p1x, p2z - p1z
    dist = math.hypot(dx, dz)
    if dist < 1.0 or shape == "CABLE":
        return [(p1x, y1, p1z), (p2x, y2, p2z)], math.hypot(dist, y2 - y1)

    t1 = MTR_ANGLE_VEC.get(ang1)
    t2 = MTR_ANGLE_VEC.get(ang2)
    if not t1 or not t2:
        return [(p1x, y1, p1z), (p2x, y2, p2z)], math.hypot(dist, y2 - y1)

    t1x, t1z = t1
    t2x, t2z = t2  # points inward from p2 toward p1

    # Check collinear straight rail: cross(p2-p1, t1) ~ 0 and t1 == -t2
    det = t1x * (-t2z) - t1z * (-t2x)  # cross(t1, -t2) = cross(t2, t1)
    cross_line = abs(dx * t1z - dz * t1x)
    dot_dir = t1x * (-t2x) + t1z * (-t2z)
    if abs(det) < 1e-6 and dot_dir > 0.999 and cross_line < 0.25:
        # Straight rail; subdivide only if very long so underground transitions stay crisp
        n_sub = max(1, min(16, int(dist / 24)))
        pts = [
            (p1x + dx * (i / n_sub), y1 + (y2 - y1) * (i / n_sub), p1z + dz * (i / n_sub))
            for i in range(n_sub + 1)
        ]
        return pts, math.hypot(dist, y2 - y1)

    # Case 1: Non-parallel tangents -> check single-bend circular arc + straight extension (MTR4 RailMath)
    # Solve p1 + u * t1 = p2 + v * t2  =>  u * t1 - v * t2 = p2 - p1
    denom = t1x * (-t2z) - t1z * (-t2x)
    if abs(denom) > 1e-5 and shape != "TWO_RADII":
        u = (dx * (-t2z) - dz * (-t2x)) / denom
        v = (t1x * dz - t1z * dx) / denom
        if u > 0.5 and v > 0.5 and max(u, v) < dist * 6.0:
            m = min(u, v)
            ix = p1x + u * t1x
            iz = p1z + u * t1z
            ax = ix - m * t1x
            az = iz - m * t1z
            bx = ix - m * t2x
            bz = iz - m * t2z

            # Compute circular arc tangent to t1 at A and (-t2) at B
            # Outward travel direction at B is (-t2x, -t2z)
            # Half-angle between t1 and -t2:
            cos_turn = max(-1.0, min(1.0, t1x * (-t2x) + t1z * (-t2z)))
            turn_angle = math.acos(cos_turn)
            if turn_angle > 1e-4:
                # Radius R = m / tan(turn_angle / 2)
                r = m / math.tan(turn_angle * 0.5)
                # Left/right normal from t1 toward B
                cross_turn = t1x * (-t2z) - t1z * (-t2x)
                sign = 1.0 if cross_turn > 0 else -1.0
                # Perpendicular to t1 pointing toward circle center
                nx = -t1z * sign
                nz = t1x * sign
                cx = ax + nx * r
                cz = az + nz * r
                a_start = math.atan2(az - cz, ax - cx)
                a_end = math.atan2(bz - cz, bx - cx)
                da = a_end - a_start
                # Wrap da to match sign and magnitude = turn_angle
                while da > math.pi: da -= 2 * math.pi
                while da < -math.pi: da += 2 * math.pi

                arc_len = abs(r * da)
                len1 = max(0.0, u - m)
                len2 = max(0.0, v - m)
                total_xz = len1 + arc_len + len2

                raw_pts = []
                if len1 > 0.5:
                    s1 = max(1, min(8, int(len1 / 24)))
                    for i in range(s1):
                        f = i / s1
                        raw_pts.append((p1x + (ax - p1x) * f, p1z + (az - p1z) * f, len1 * f))
                arc_steps = max(4, min(20, int(arc_len / 5) + 1))
                for i in range(arc_steps + 1):
                    f = i / arc_steps
                    ang = a_start + da * f
                    raw_pts.append((cx + r * math.cos(ang), cz + r * math.sin(ang), len1 + arc_len * f))
                if len2 > 0.5:
                    s2 = max(1, min(8, int(len2 / 24)))
                    for i in range(1, s2 + 1):
                        f = i / s2
                        raw_pts.append((bx + (p2x - bx) * f, bz + (p2z - bz) * f, len1 + arc_len + len2 * f))

                pts = []
                for px, pz, s_dist in raw_pts:
                    frac = s_dist / total_xz if total_xz > 0 else 0.0
                    # Smoothstep Y slope matches MTR vertical cosine ease
                    yf = 0.5 - 0.5 * math.cos(math.pi * frac)
                    pts.append((px, y1 + (y2 - y1) * yf, pz))
                return pts, math.hypot(total_xz, y2 - y1)

    # Case 2: S-curve / TWO_RADII / fallback smooth cubic Bezier using exact endpoint tangents
    h = dist * 0.42
    c1x, c1z = p1x + t1x * h, p1z + t1z * h
    c2x, c2z = p2x + t2x * h, p2z + t2z * h
    steps = max(6, min(20, int(dist / 6)))
    pts = []
    arc = 0.0
    prev = None
    for i in range(steps + 1):
        t = i / steps
        mt = 1.0 - t
        b0 = mt * mt * mt
        b1 = 3 * mt * mt * t
        b2 = 3 * mt * t * t
        b3 = t * t * t
        px = b0 * p1x + b1 * c1x + b2 * c2x + b3 * p2x
        pz = b0 * p1z + b1 * c1z + b2 * c2z + b3 * p2z
        yf = 0.5 - 0.5 * math.cos(math.pi * t)
        py = y1 + (y2 - y1) * yf
        if prev is not None:
            arc += math.sqrt((px - prev[0]) ** 2 + (py - prev[1]) ** 2 + (pz - prev[2]) ** 2)
        prev = (px, py, pz)
        pts.append(prev)
    return pts, arc


def dijkstra_dist(adj, start_nodes, target_nodes_set):
    """Run multi-source Dijkstra; returns dict target_node -> min_dist (or None if unreachable)."""
    if not start_nodes:
        return {}
    dist = {}
    pq = []
    for s in start_nodes:
        if s in adj:
            dist[s] = 0.0
            heapq.heappush(pq, (0.0, s))
    found = {}
    remaining = len(target_nodes_set)
    while pq and remaining > 0:
        d, u = heapq.heappop(pq)
        if d > dist.get(u, 1e18):
            continue
        if u in target_nodes_set and u not in found:
            found[u] = d
            remaining -= 1
            if remaining == 0:
                break
        for v, w in adj.get(u, ()):
            nd = d + w
            if nd < dist.get(v, 1e18):
                dist[v] = nd
                heapq.heappush(pq, (nd, v))
    return found


def dijkstra_rail_path(adj, edge_pts, start_nodes, target_nodes_set):
    """Find shortest smooth rail path (dist, [n0, n1, ...]) avoiding impossible sharp switchback U-turns."""
    if not start_nodes or not target_nodes_set:
        return None, []

    def edge_dirs(u, v):
        pts = edge_pts.get((u, v))
        if pts and len(pts) >= 2:
            d0x, d0z = pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]
            d1x, d1z = pts[-1][0] - pts[-2][0], pts[-1][1] - pts[-2][1]
        else:
            d0x, d0z = v[0] - u[0], v[2] - u[2]
            d1x, d1z = d0x, d0z
        l0 = math.hypot(d0x, d0z) or 1.0
        l1 = math.hypot(d1x, d1z) or 1.0
        return (d0x / l0, d0z / l0), (d1x / l1, d1z / l1)

    def run(strict_turn):
        dist = {}
        prev = {}
        pq = []
        for s in start_nodes:
            if s in adj:
                st = (None, s)
                dist[st] = 0.0
                heapq.heappush(pq, (0.0, st))
        while pq:
            d, st = heapq.heappop(pq)
            if d > dist.get(st, 1e18):
                continue
            p_node, u = st
            if u in target_nodes_set and (p_node is not None or u in start_nodes):
                path = [u]
                cur = st
                while prev.get(cur) is not None:
                    cur = prev[cur]
                    path.append(cur[1])
                path.reverse()
                return d, path
            in_dir = edge_dirs(p_node, u)[1] if p_node is not None else None
            for v, w in adj.get(u, ()):
                if p_node is not None and v == p_node:
                    continue
                if strict_turn and in_dir is not None:
                    out_dir = edge_dirs(u, v)[0]
                    if in_dir[0] * out_dir[0] + in_dir[1] * out_dir[1] < -0.25:
                        continue
                nst = (u, v)
                nd = d + w
                if nd < dist.get(nst, 1e18):
                    dist[nst] = nd
                    prev[nst] = st
                    heapq.heappush(pq, (nd, nst))
        return None, []

    d, path = run(True)
    if d is None:
        d, path = run(False)
    return d, path


def simplify_polyline_2d(pts, min_dist=0.35, sin_tol=0.012):
    """Merge nearly-collinear/duplicate 2D route vertices while keeping curves silky smooth."""
    if len(pts) <= 2:
        return pts
    out = [pts[0]]
    for pt in pts[1:]:
        dx = pt[0] - out[-1][0]
        dz = pt[1] - out[-1][1]
        if dx * dx + dz * dz < min_dist * min_dist:
            continue
        if len(out) >= 2:
            ax, az = out[-2]
            bx, bz = out[-1]
            vx1, vz1 = bx - ax, bz - az
            vx2, vz2 = pt[0] - bx, pt[1] - bz
            l1 = math.hypot(vx1, vz1)
            l2 = math.hypot(vx2, vz2)
            if l1 > 1e-6 and l2 > 1e-6:
                cross = abs(vx1 * vz2 - vz1 * vx2) / (l1 * l2)
                dot = (vx1 * vx2 + vz1 * vz2) / (l1 * l2)
                if cross < sin_tol and dot > 0.9:
                    out[-1] = pt
                    continue
        out.append(pt)
    if out[-1] != pts[-1]:
        out.append(pts[-1])
    return out


def build_station_adjacency(rail_adj, edge_pts, station_nodes_map, station_centers, node_pos):
    """Condense a full rail graph into a compact station-to-station adjacency list with curved geometry.

    Seeds each station's rail nodes by their distance to the station center and adds the destination
    center offset on arrival, guaranteeing exact center-to-center track lengths (always >= straight
    distance even across multi-station transfers!) plus exact curved polylines for highlighting.
    """
    node_to_stations = {}
    for sid, nodes in station_nodes_map.items():
        for n in nodes:
            node_to_stations.setdefault(n, []).append(sid)

    st_edges = {}  # (min_sid, max_sid) -> (min_dist, pts_from_min_to_max)
    for sid, starts in station_nodes_map.items():
        if not starts:
            continue
        cx, cz = station_centers[sid]
        dist = {}
        prev = {}
        pq = []
        for s in starts:
            if s in rail_adj:
                sx, sz = node_pos(s)
                d0 = math.hypot(sx - cx, sz - cz)
                if d0 < dist.get(s, 1e18):
                    dist[s] = d0
                    prev[s] = None
                    heapq.heappush(pq, (d0, s))

        while pq:
            d, u = heapq.heappop(pq)
            if d > dist.get(u, 1e18):
                continue
            owners = node_to_stations.get(u)
            hit_other = False
            if owners:
                ux, uz = node_pos(u)
                for oid in owners:
                    if oid != sid:
                        if u not in starts:
                            hit_other = True
                        ocx, ocz = station_centers[oid]
                        total_d = d + math.hypot(ux - ocx, uz - ocz)
                        key = (sid, oid) if sid < oid else (oid, sid)
                        if total_d < st_edges.get(key, (1e18, None))[0]:
                            # Reconstruct curved rail polyline from sid -> oid
                            npath = []
                            cur = u
                            while cur is not None:
                                npath.append(cur)
                                cur = prev.get(cur)
                            npath.reverse()
                            pts = [[round(cx, 1), round(cz, 1)]]
                            if len(npath) == 1:
                                pts.append([round(ux, 1), round(uz, 1)])
                            else:
                                for k in range(len(npath) - 1):
                                    ep = edge_pts.get((npath[k], npath[k + 1]))
                                    if ep:
                                        pts.extend(ep)
                                    else:
                                        ax, az = node_pos(npath[k])
                                        bx, bz = node_pos(npath[k + 1])
                                        pts.append([round(ax, 1), round(az, 1)])
                                        pts.append([round(bx, 1), round(bz, 1)])
                            pts.append([round(ocx, 1), round(ocz, 1)])
                            pts = simplify_polyline_2d(pts, min_dist=0.5, sin_tol=0.015)
                            if sid > oid:
                                pts = pts[::-1]
                            st_edges[key] = (total_d, pts)
            if hit_other:
                continue  # Don't route past an intermediate station
            for v, w in rail_adj.get(u, ()):
                nd = d + w
                if nd < dist.get(v, 1e18):
                    dist[v] = nd
                    prev[v] = u
                    heapq.heappush(pq, (nd, v))

    return [[a, b, round(d, 1), pts] for (a, b), (d, pts) in sorted(st_edges.items())]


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
                    sid_raw = d.get("id", 0)
                    sid_hex = format(int(sid_raw) & ((1 << 64) - 1), "016X") if isinstance(sid_raw, int) else str(sid_raw)
                    stations.append({
                        "hexId": sid_hex,
                        "name": d.get("name", ""),
                        "cx": (x1 + x2) // 2,
                        "cz": (z1 + z2) // 2,
                        "x1": x1, "x2": x2, "z1": z1, "z2": z2,
                        "color": f"#{(d.get('color', 0) & 0xFFFFFF):06x}",
                    })
                except Exception:
                    pass
    stations.sort(key=lambda s: s["name"])
    for idx, s in enumerate(stations):
        s["id"] = idx

    def find_station_for_point(x, z):
        # Prefer bounding box containment (with 4-block pad), else nearest within 160 blocks
        for s in stations:
            if s["x1"] - 4 <= x <= s["x2"] + 4 and s["z1"] - 4 <= z <= s["z2"] + 4:
                return s["id"]
        best_id, best_d = None, 160.0
        for s in stations:
            d = math.hypot(s["cx"] - x, s["cz"] - z)
            if d < best_d:
                best_d = d
                best_id = s["id"]
        return best_id

    # 2. MTR Platforms (keep both endpoints so they link directly to MTR rail nodes!)
    platforms = {}
    pf_dir = os.path.join(mtr_base, "platforms")
    if os.path.isdir(pf_dir):
        for r, _, fs in os.walk(pf_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    p1, p2 = d.get("position1", {}), d.get("position2", {})
                    n1 = (int(p1.get("x", 0)), int(p1.get("y", 0)), int(p1.get("z", 0)))
                    n2 = (int(p2.get("x", 0)), int(p2.get("y", 0)), int(p2.get("z", 0)))
                    mx, mz = (n1[0] + n2[0]) // 2, (n1[2] + n2[2]) // 2
                    pf_len = math.hypot(n2[0] - n1[0], n2[2] - n1[2])
                    sid = find_station_for_point(mx, mz)
                    platforms[d["id"]] = {
                        "mx": mx, "mz": mz, "n1": n1, "n2": n2, "len": pf_len,
                        "stationId": sid, "name": d.get("name", ""),
                    }
                except Exception:
                    pass

    # 3. MTR Rails (curved tessellation + rail graph for exact track distances & curved routes!)
    mtr_rails = []
    mtr_adj = {}       # (x,y,z) -> [(v, arc_len), ...]
    mtr_edge_pts = {}  # (u, v) -> [[x, z], ...] exact curved polyline
    depth_counts = {"surface": 0, "underground": 0, "elevated": 0}
    raw_mtr_count = 0
    def classify_mtr_mode(tm) -> int:
        s = str(tm or "TRAIN").upper()
        if s == "CABLE_CAR":
            return 1
        if s == "BOAT":
            return 2
        if s == "AIRPLANE":
            return 3
        return 0

    rl_dir = os.path.join(mtr_base, "rails")
    if os.path.isdir(rl_dir):
        for r, _, fs in os.walk(rl_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    p1, p2 = d.get("position1", {}), d.get("position2", {})
                    x1, y1, z1 = int(p1.get("x", 0)), int(p1.get("y", 0)), int(p1.get("z", 0))
                    x2, y2, z2 = int(p2.get("x", 0)), int(p2.get("y", 0)), int(p2.get("z", 0))
                    ang1, ang2 = d.get("angle1", ""), d.get("angle2", "")
                    shape = d.get("shape", "QUADRATIC")
                    tmode = classify_mtr_mode(d.get("transportMode"))
                    pts, arc_len = tessellate_mtr_rail(x1, y1, z1, ang1, x2, y2, z2, ang2, shape)
                    raw_mtr_count += 1

                    u, v = (x1, y1, z1), (x2, y2, z2)
                    mtr_adj.setdefault(u, []).append((v, arc_len))
                    mtr_adj.setdefault(v, []).append((u, arc_len))
                    pts2d = [[round(p[0], 1), round(p[2], 1)] for p in pts]
                    mtr_edge_pts[(u, v)] = pts2d
                    mtr_edge_pts[(v, u)] = pts2d[::-1]

                    # Classify depth per sub-segment with isolated-flicker smoothing (removes tree-canopy / pier noise)
                    raw_cls = [
                        hm_cache.classify_depth(
                            (pts[k][0] + pts[k + 1][0]) * 0.5,
                            (pts[k][1] + pts[k + 1][1]) * 0.5,
                            (pts[k][2] + pts[k + 1][2]) * 0.5,
                        )
                        for k in range(len(pts) - 1)
                    ]
                    if len(raw_cls) >= 3:
                        # Majority smoothing over 5-segment window to eliminate short tree/hillock blips
                        smoothed = list(raw_cls)
                        for k in range(len(raw_cls)):
                            win = raw_cls[max(0, k - 2) : min(len(raw_cls), k + 3)]
                            counts = (win.count(0), win.count(1), win.count(2))
                            best_c = counts.index(max(counts))
                            if counts[best_c] > len(win) // 2:
                                smoothed[k] = best_c
                        raw_cls = smoothed

                    segs = []
                    for k in range(len(pts) - 1):
                        ax, ay, az = pts[k]
                        bx, by, bz = pts[k + 1]
                        cls = raw_cls[k]
                        if segs and segs[-1][6] == cls and segs[-1][7] == tmode:
                            px1, py1, pz1, px2, py2, pz2, _, _ = segs[-1]
                            # 3D collinear check so slopes & curves stay exact while flat straights merge
                            vx1, vy1, vz1 = px2 - px1, py2 - py1, pz2 - pz1
                            vx2, vy2, vz2 = bx - ax, by - ay, bz - az
                            l1 = math.sqrt(vx1*vx1 + vy1*vy1 + vz1*vz1)
                            l2 = math.sqrt(vx2*vx2 + vy2*vy2 + vz2*vz2)
                            if l1 > 1e-6 and l2 > 1e-6:
                                cx_p = vy1 * vz2 - vz1 * vy2
                                cy_p = vz1 * vx2 - vx1 * vz2
                                cz_p = vx1 * vy2 - vy1 * vx2
                                if math.sqrt(cx_p*cx_p + cy_p*cy_p + cz_p*cz_p) / (l1 * l2) < 0.005:
                                    segs[-1][3] = round(bx, 1)
                                    segs[-1][4] = round(by, 1)
                                    segs[-1][5] = round(bz, 1)
                                    continue
                        segs.append([round(ax, 1), round(ay, 1), round(az, 1), round(bx, 1), round(by, 1), round(bz, 1), cls, tmode])
                    for seg in segs:
                        cls = seg[6]
                        depth_counts["surface" if cls == 0 else ("underground" if cls == 1 else "elevated")] += 1
                        mtr_rails.append(seg)
                except Exception:
                    pass

    # Link MTR station -> its rail graph nodes (from platforms + rail nodes inside station bbox)
    mtr_station_nodes = {s["id"]: set() for s in stations}
    mtr_station_ys = {s["id"]: [] for s in stations}
    for pf in platforms.values():
        sid = pf["stationId"]
        if sid is not None:
            mtr_station_ys[sid].append((pf["n1"][1] + pf["n2"][1]) * 0.5)
            if pf["n1"] in mtr_adj: mtr_station_nodes[sid].add(pf["n1"])
            if pf["n2"] in mtr_adj: mtr_station_nodes[sid].add(pf["n2"])
    for node in mtr_adj.keys():
        nx, ny, nz = node
        for s in stations:
            if s["x1"] <= nx <= s["x2"] and s["z1"] <= nz <= s["z2"]:
                mtr_station_nodes[s["id"]].add(node)
                mtr_station_ys[s["id"]].append(ny)
                break
    for s in stations:
        ys = mtr_station_ys[s["id"]]
        s["cy"] = round(sum(ys) / len(ys)) if ys else 70

    mtr_station_centers = {s["id"]: (s["cx"], s["cz"]) for s in stations}
    mtr_station_graph = build_station_adjacency(
        mtr_adj, mtr_edge_pts, mtr_station_nodes, mtr_station_centers, lambda n: (n[0], n[2])
    )

    # 3b. MTR Depots & Sidings -> exact train car counts & car lengths per route!
    route_consist = {}  # routeIdHex -> (carCount, avgCarLen)
    depots_list = []
    dp_dir = os.path.join(mtr_base, "depots")
    if os.path.isdir(dp_dir):
        for r, _, fs in os.walk(dp_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    p1, p2 = d.get("position1", {}), d.get("position2", {})
                    depots_list.append({
                        "x1": min(p1.get("x", 0), p2.get("x", 0)), "x2": max(p1.get("x", 0), p2.get("x", 0)),
                        "z1": min(p1.get("z", 0), p2.get("z", 0)), "z2": max(p1.get("z", 0), p2.get("z", 0)),
                        "routeIds": [format(int(rid) & ((1 << 64) - 1), "016X") for rid in d.get("routeIds", [])],
                        "consists": [],
                    })
                except Exception:
                    pass
    sd_dir = os.path.join(mtr_base, "sidings")
    if os.path.isdir(sd_dir) and depots_list:
        for r, _, fs in os.walk(sd_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    vcars = d.get("vehicleCars") or []
                    if not vcars:
                        continue
                    p1, p2 = d.get("position1", {}), d.get("position2", {})
                    mx = (p1.get("x", 0) + p2.get("x", 0)) * 0.5
                    mz = (p1.get("z", 0) + p2.get("z", 0)) * 0.5
                    avg_len = round(sum(float(c.get("length", 20.0)) for c in vcars) / len(vcars), 1)
                    for dep in depots_list:
                        if dep["x1"] - 2 <= mx <= dep["x2"] + 2 and dep["z1"] - 2 <= mz <= dep["z2"] + 2:
                            dep["consists"].append((len(vcars), avg_len))
                            break
                except Exception:
                    pass
    for dep in depots_list:
        if not dep["consists"]:
            continue
        best = max(dep["consists"], key=lambda x: (dep["consists"].count(x), x[0]))
        for rid in dep["routeIds"]:
            route_consist[rid] = best

    # 4. MTR Routes with per-hop inter-station distances (trackDist + straightDist + cumTrackDist!)
    routes = []
    rt_dir = os.path.join(mtr_base, "routes")
    if os.path.isdir(rt_dir):
        for r, _, fs in os.walk(rt_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    if d.get("hidden"):
                        continue
                    pf_list = [platforms[pd["platformId"]] for pd in d.get("routePlatformData", []) if pd.get("platformId") in platforms]
                    if len(pf_list) < 2:
                        continue
                    stops = []
                    route_pts = []
                    prev_end_node = None
                    cum_track = 0.0
                    for idx, pf in enumerate(pf_list):
                        sid = pf["stationId"]
                        st_name = stations[sid]["name"] if sid is not None else f"({pf['mx']},{pf['mz']})"
                        track_d = 0.0
                        straight_d = 0.0
                        if idx > 0:
                            prev_pf = pf_list[idx - 1]
                            straight_d = math.hypot(pf["mx"] - prev_pf["mx"], pf["mz"] - prev_pf["mz"])
                            # Exact platform-to-platform curved rail path via Dijkstra
                            starts = [n for n in (prev_pf["n1"], prev_pf["n2"]) if n in mtr_adj]
                            targets = {n for n in (pf["n1"], pf["n2"]) if n in mtr_adj}
                            if not starts and prev_pf["stationId"] is not None:
                                starts = list(mtr_station_nodes.get(prev_pf["stationId"], ()))
                            if not targets and sid is not None:
                                targets = set(mtr_station_nodes.get(sid, ()))
                            best_d, node_path = dijkstra_rail_path(mtr_adj, mtr_edge_pts, starts, targets) if (starts and targets) else (None, [])
                            hop_raw = []
                            if best_d is not None and len(node_path) >= 2:
                                # Add half platform lengths so distance reflects platform-center to platform-center
                                track_d = best_d + 0.5 * (prev_pf["len"] + pf["len"])
                                if track_d < straight_d:
                                    track_d = straight_d
                                # Stitch platform segment if previous hop ended at the opposite end of prev_pf
                                if prev_end_node is not None and prev_end_node != node_path[0]:
                                    pf_bridge = mtr_edge_pts.get((prev_end_node, node_path[0]))
                                    if pf_bridge:
                                        hop_raw.extend(pf_bridge)
                                for k in range(len(node_path) - 1):
                                    ep = mtr_edge_pts.get((node_path[k], node_path[k + 1]))
                                    if ep:
                                        hop_raw.extend(ep)
                                    else:
                                        a_n, b_n = node_path[k], node_path[k + 1]
                                        hop_raw.append([a_n[0], a_n[2]])
                                        hop_raw.append([b_n[0], b_n[2]])
                                prev_end_node = node_path[-1]
                            else:
                                track_d = straight_d
                                hop_raw.append([prev_pf["mx"], prev_pf["mz"]])
                                hop_raw.append([pf["mx"], pf["mz"]])
                                prev_end_node = None
                            hop_pts = simplify_polyline_2d(hop_raw)
                            for pt in hop_pts:
                                if route_pts and route_pts[-1] == pt:
                                    continue
                                route_pts.append(pt)
                            cum_track += track_d
                        stops.append({
                            "sid": sid,
                            "name": st_name,
                            "x": pf["mx"],
                            "z": pf["mz"],
                            "trackDist": round(track_d, 1),
                            "straightDist": round(straight_d, 1),
                            "cumDist": round(cum_track, 1),
                            "pi": max(0, len(route_pts) - 1),
                        })
                    # Include final platform span so the colored line reaches the end of the last platform
                    last_pf = pf_list[-1]
                    if prev_end_node is not None:
                        other = last_pf["n2"] if prev_end_node == last_pf["n1"] else (last_pf["n1"] if prev_end_node == last_pf["n2"] else None)
                        if other is not None and (prev_end_node, other) in mtr_edge_pts:
                            for pt in simplify_polyline_2d(mtr_edge_pts[(prev_end_node, other)]):
                                if route_pts and route_pts[-1] == pt:
                                    continue
                                route_pts.append(pt)
                            if stops:
                                stops[-1]["pi"] = max(0, len(route_pts) - 1)
                    if len(route_pts) < 2:
                        route_pts = [[s["x"], s["z"]] for s in stops]
                        for s_idx, s in enumerate(stops):
                            s["pi"] = s_idx
                    rid_raw = d.get("id", 0)
                    rid_hex = format(int(rid_raw) & ((1 << 64) - 1), "016X") if isinstance(rid_raw, int) else str(rid_raw)
                    t_mode = classify_mtr_mode(d.get("transportMode"))
                    cars_n, car_len = route_consist.get(rid_hex, (1 if t_mode != 0 else 4, 6.0 if t_mode != 0 else 20.0))
                    routes.append({
                        "id": rid_hex,
                        "name": d.get("name", ""),
                        "number": d.get("routeNumber", ""),
                        "color": f"#{(d.get('color', 0) & 0xFFFFFF):06x}",
                        "mode": t_mode,
                        "cars": cars_n,
                        "carLen": car_len,
                        "totalDist": round(cum_track, 1),
                        "pts": route_pts,
                        "stops": stops,
                    })
                except Exception:
                    pass
    routes.sort(key=lambda rt: rt["name"])

    # 5. Create Tracks & Create Stations (world/data/create_tracks.dat)
    # TrackNodeLocation stores X, Y, Z in half-block units (real_coord = value * 0.5)
    create_rails = []
    create_stations = []
    create_station_graph = []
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

            def tessellate_create_curve(ed, fallback_p1, fallback_p2):
                starts = ed.get("Starts")
                axes = ed.get("Axes")
                if not starts or not axes or len(starts) < 2 or len(axes) < 2:
                    p1, p2 = fallback_p1, fallback_p2
                    return [p1, p2], math.sqrt((p2[0]-p1[0])**2 + (p2[1]-p1[1])**2 + (p2[2]-p1[2])**2)
                p0 = starts[0].get("V")
                p3 = starts[1].get("V")
                a0 = axes[0].get("V")
                a1 = axes[1].get("V")
                if not (p0 and p3 and a0 and a1):
                    p1, p2 = fallback_p1, fallback_p2
                    return [p1, p2], math.sqrt((p2[0]-p1[0])**2 + (p2[1]-p1[1])**2 + (p2[2]-p1[2])**2)
                dx, dy, dz = p3[0] - p0[0], p3[1] - p0[1], p3[2] - p0[2]
                dist = math.sqrt(dx * dx + dy * dy + dz * dz)
                if dist < 2.0:
                    return [(p0[0], p0[1], p0[2]), (p3[0], p3[1], p3[2])], dist
                h = dist * 0.42
                p1 = (p0[0] + a0[0] * h, p0[1] + a0[1] * h, p0[2] + a0[2] * h)
                p2 = (p3[0] + a1[0] * h, p3[1] + a1[1] * h, p3[2] + a1[2] * h)
                steps = max(4, min(16, int(dist / 6)))
                pts = []
                arc = 0.0
                prev = None
                for s in range(steps + 1):
                    t = s / steps
                    mt = 1.0 - t
                    b0 = mt * mt * mt
                    b1 = 3 * mt * mt * t
                    b2 = 3 * mt * t * t
                    b3 = t * t * t
                    cur = (
                        b0 * p0[0] + b1 * p1[0] + b2 * p2[0] + b3 * p3[0],
                        b0 * p0[1] + b1 * p1[1] + b2 * p2[1] + b3 * p3[1],
                        b0 * p0[2] + b1 * p1[2] + b2 * p2[2] + b3 * p3[2],
                    )
                    if prev is not None:
                        arc += math.sqrt((cur[0]-prev[0])**2 + (cur[1]-prev[1])**2 + (cur[2]-prev[2])**2)
                    prev = cur
                    pts.append(cur)
                return pts, arc

            def classify_create_gauge(material: str) -> int:
                m = str(material or "").lower()
                if "monorail" in m:
                    return 1  # monorail
                if "_narrow" in m or m.endswith("narrow"):
                    return 2  # narrow gauge
                if "_wide" in m or m.endswith("wide"):
                    return 3  # wide gauge
                return 0  # standard gauge

            create_adj = {}  # (rawX, rawY, rawZ) -> [(v, arc_len), ...]
            create_edge_pts = {}  # (k1, k2) -> [[x, z], ...]
            edge_gauge = {}  # (k1, k2) -> gauge
            create_gauge_counts = {"standard": 0, "monorail": 0, "narrow": 0, "wide": 0}
            gauge_names = ("standard", "monorail", "narrow", "wide")
            raw_create_sts = []  # (name, x, y, z, edge_nodes, gauge)

            for g in data.get("RailGraphs", []):
                nodes = g.get("Nodes", [])
                coords = []
                raw_keys = []
                in_ow = []
                for n in nodes:
                    loc = n.get("Location", {})
                    in_ow.append(loc.get("D", ow_idx) == ow_idx)
                    rx, ry, rz = int(loc.get("X", 0)), int(loc.get("Y", 0)), int(loc.get("Z", 0))
                    raw_keys.append((rx, ry, rz))
                    coords.append((rx * 0.5, ry * 0.5, rz * 0.5))
                for i, n in enumerate(nodes):
                    if not in_ow[i]:
                        continue
                    c1 = coords[i]
                    k1 = raw_keys[i]
                    for c in n.get("Connections", []):
                        to = c.get("To", -1)
                        if 0 <= to < len(coords) and to > i and in_ow[to]:
                            c2 = coords[to]
                            k2 = raw_keys[to]
                            ed = c.get("EdgeData", {})
                            gauge = classify_create_gauge(ed.get("Material", ""))
                            edge_gauge[(k1, k2)] = gauge
                            edge_gauge[(k2, k1)] = gauge
                            pts, arc = tessellate_create_curve(ed, c1, c2)
                            create_adj.setdefault(k1, []).append((k2, arc))
                            create_adj.setdefault(k2, []).append((k1, arc))
                            cpts2d = [[round(p[0], 1), round(p[2], 1)] for p in pts]
                            create_edge_pts[(k1, k2)] = cpts2d
                            create_edge_pts[(k2, k1)] = cpts2d[::-1]
                            for k in range(len(pts) - 1):
                                ax, ay, az = pts[k]
                                bx, by, bz = pts[k + 1]
                                cls = hm_cache.classify_depth((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5)
                                create_gauge_counts[gauge_names[gauge]] += 1
                                create_rails.append([round(ax, 1), round(ay, 1), round(az, 1), round(bx, 1), round(by, 1), round(bz, 1), cls, gauge])

                # Extract Overworld Create stations (detecting gauge from attached edge!)
                for st in g.get("Points", {}).get("create:station", []):
                    if st.get("TileDimension", ow_idx) != ow_idx:
                        continue
                    name = str(st.get("Name", "")).strip() or "Track Station"
                    tp = st.get("TilePos", {})
                    tx, ty, tz = int(tp.get("X", 0)), int(tp.get("Y", 0)), int(tp.get("Z", 0))
                    edge_nodes = []
                    for en in st.get("Edge", []):
                        if en.get("D", ow_idx) == ow_idx:
                            ek = (int(en.get("X", 0)), int(en.get("Y", 0)), int(en.get("Z", 0)))
                            if ek in create_adj:
                                edge_nodes.append(ek)
                    st_gauge = 0
                    if len(edge_nodes) >= 2 and (edge_nodes[0], edge_nodes[1]) in edge_gauge:
                        st_gauge = edge_gauge[(edge_nodes[0], edge_nodes[1])]
                    raw_create_sts.append((name, tx, ty, tz, edge_nodes, st_gauge))

            # Deduplicate identical Create station names within 120 blocks (bidirectional platform markers)
            grouped = []  # list of dicts: name, xs, ys, zs, nodes, gauge
            for name, tx, ty, tz, enodes, sg in raw_create_sts:
                merged = False
                for grp in grouped:
                    if grp["name"] == name:
                        mx = sum(grp["xs"]) / len(grp["xs"])
                        mz = sum(grp["zs"]) / len(grp["zs"])
                        if math.hypot(mx - tx, mz - tz) <= 120.0:
                            grp["xs"].append(tx); grp["ys"].append(ty); grp["zs"].append(tz)
                            grp["nodes"].update(enodes)
                            if sg != 0:
                                grp["gauge"] = sg
                            merged = True
                            break
                if not merged:
                    grouped.append({"name": name, "xs": [tx], "ys": [ty], "zs": [tz], "nodes": set(enodes), "gauge": sg})

            grouped.sort(key=lambda g: g["name"])
            create_st_nodes = {}
            for idx, grp in enumerate(grouped):
                create_stations.append({
                    "id": idx,
                    "name": grp["name"],
                    "cx": round(sum(grp["xs"]) / len(grp["xs"])),
                    "cy": round(sum(grp["ys"]) / len(grp["ys"])),
                    "cz": round(sum(grp["zs"]) / len(grp["zs"])),
                    "gauge": grp["gauge"],
                })
                create_st_nodes[idx] = grp["nodes"]

            create_station_centers = {s["id"]: (s["cx"], s["cz"]) for s in create_stations}
            create_station_graph = build_station_adjacency(
                create_adj, create_edge_pts, create_st_nodes, create_station_centers, lambda n: (n[0] * 0.5, n[2] * 0.5)
            )
        except Exception as e:
            print(f"[extract_overlay] Warning reading create_tracks.dat: {e}", flush=True)

    # 6. FTB Chunks claims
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
        "createStations": create_stations,
        "routes": routes,
        "mtrRails": mtr_rails,
        "mtrStationGraph": mtr_station_graph,
        "createRails": create_rails,
        "createStationGraph": create_station_graph,
        "depthCounts": depth_counts,
        "ftbClaims": ftb_claims,
    }
    with open(out_path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(out_path + ".tmp", out_path)
    dt = time.monotonic() - t0
    print(
        f"[extract_overlay] Done in {dt:.2f}s -> MTR stations={len(stations)}, routes={len(routes)}, "
        f"mtrRails={raw_mtr_count}->{len(mtr_rails)} segs, mtrGraphEdges={len(mtr_station_graph)}, "
        f"Create stations={len(create_stations)}, createRails={len(create_rails)} segs, "
        f"createGraphEdges={len(create_station_graph)}, ftb={len(ftb_claims)}",
        flush=True,
    )


if __name__ == "__main__":
    main()
