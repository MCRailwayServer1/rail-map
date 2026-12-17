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


MTR_ANGLE_DEG = {
    "E": 0.0, "SEE": 22.5, "SE": 45.0, "SSE": 67.5,
    "S": 90.0, "SSW": 112.5, "SW": 135.0, "SWW": 157.5,
    "W": -180.0, "NWW": -157.5, "NW": -135.0, "NNW": -112.5,
    "N": -90.0, "NNE": -67.5, "NE": -45.0, "NEE": -22.5,
}
MTR_ANGLE_ORDER = ["E", "SEE", "SE", "SSE", "S", "SSW", "SW", "SWW", "W", "NWW", "NW", "NNW", "N", "NNE", "NE", "NEE"]
MTR_ANGLE_IDX = {name: i for i, name in enumerate(MTR_ANGLE_ORDER)}


def _mtr_angle_props(idx):
    idx = idx % 16
    deg = MTR_ANGLE_DEG[MTR_ANGLE_ORDER[idx]]
    rad = math.radians(deg)
    return idx, rad, math.sin(rad), math.cos(rad), math.tan(rad), math.tan(rad * 0.5)


def _mtr_t_bounds(x, h, z, k, r, t_start=None, reverse=False):
    t = math.atan2(z - k, x - h) * r
    if t_start is not None:
        if t < t_start and not reverse:
            return t + 2.0 * math.pi * r
        if t > t_start and reverse:
            return t - 2.0 * math.pi * r
    return t


def _mtr_pos_xz(h, k, r, t, is_straight):
    if is_straight:
        r_term = 0.0 if (abs(h) >= 0.5 and abs(k) >= 0.5) else r
        return (h * t + k * r_term + 0.5, k * t + h * r + 0.5)
    return (h + r * math.cos(t / r) + 0.5, k + r * math.sin(t / r) + 0.5)


def tessellate_mtr_rail(x1, y1, z1, ang1, x2, y2, z2, ang2, shape):
    """Exact port of MTR4 org.mtr.core.data.RailMath horizontal curve geometry + smooth vertical slope.

    Handles collinear straights, parallel S-curves (two tangent circular arcs),
    straight+arc, and arc+straight identically for QUADRATIC and TWO_RADII rails.
    """
    p1x, p1z = x1 + 0.5, z1 + 0.5
    p2x, p2z = x2 + 0.5, z2 + 0.5
    dx, dz = float(x2 - x1), float(z2 - z1)
    dist = math.hypot(dx, dz)
    if dist < 1.0 or shape == "CABLE":
        return [(p1x, y1, p1z), (p2x, y2, p2z)], math.hypot(dist, y2 - y1)

    if ang1 not in MTR_ANGLE_IDX or ang2 not in MTR_ANGLE_IDX:
        return [(p1x, y1, p1z), (p2x, y2, p2z)], math.hypot(dist, y2 - y1)

    idx1, rad1, sin1, cos1, _, _ = _mtr_angle_props(MTR_ANGLE_IDX[ang1])
    idx2, rad2, sin2, cos2, _, _ = _mtr_angle_props(MTR_ANGLE_IDX[ang2])

    # Vector(x2-x1, 0, z2-z1).rotateY(angle1.angleRadians)
    vec_x = dx * cos1 + dz * sin1
    vec_z = dz * cos1 - dx * sin1

    h1 = k1 = r1 = t_start1 = t_end1 = 0.0
    h2 = k2 = r2 = t_start2 = t_end2 = 0.0
    rev1 = rev2 = False
    st1 = st2 = True
    valid = True
    EPS = 1e-4

    if (idx1 % 8) == (idx2 % 8):
        # Parallel angles
        if abs(vec_z) < EPS:
            # Pure straight rail
            h1, k1 = cos1, sin1
            if abs(h1) >= 0.5 and abs(k1) >= 0.5:
                r1 = (h1 * z1 - k1 * x1) / h1 / h1
                t_start1 = x1 / h1
                t_end1 = x2 / h1
            else:
                _, _, _, cos2a, _, _ = _mtr_angle_props(idx1 + idx1)
                r1 = (h1 * z1 - k1 * x1) / cos2a
                t_start1 = (h1 * x1 - k1 * z1) / cos2a
                t_end1 = (h1 * x2 - k1 * z2) / cos2a
            rev1 = t_start1 > t_end1
            st1 = st2 = True
        elif abs(vec_x) > EPS:
            # Parallel S-curve: two equal-radius tangent circular arcs meeting at midpoint
            rad_signed = (vec_z * vec_z + vec_x * vec_x) / (4.0 * vec_z)
            r1 = r2 = abs(rad_signed)
            h1 = x1 - rad_signed * sin1
            k1 = z1 + rad_signed * cos1
            h2 = x2 - rad_signed * sin2
            k2 = z2 + rad_signed * cos2
            rev1 = (vec_z < 0) != (vec_x < 0)
            rev2 = not rev1
            t_start1 = _mtr_t_bounds(x1, h1, z1, k1, r1)
            t_end1 = _mtr_t_bounds(x1 + dx * 0.5, h1, z1 + dz * 0.5, k1, r1, t_start1, rev1)
            t_start2 = _mtr_t_bounds(x1 + dx * 0.5, h2, z1 + dz * 0.5, k2, r2)
            t_end2 = _mtr_t_bounds(x2, h2, z2, k2, r2, t_start2, rev2)
            st1 = st2 = False
        else:
            valid = False
    else:
        # Non-parallel angles: straight+arc or arc+straight
        n_idx1 = (idx1 + 8) % 16 if vec_x < -EPS else idx1
        n_idx2 = (idx2 + 8) % 16 if (cos2 * dx + sin2 * dz) < -EPS else idx2
        _, _, nsin1, ncos1, _, _ = _mtr_angle_props(n_idx1)
        _, _, nsin2, ncos2, _, _ = _mtr_angle_props(n_idx2)
        ang_to_end = math.atan2(vec_z, vec_x)
        d_idx, d_rad, d_sin, d_cos, d_tan, d_htan = _mtr_angle_props(n_idx2 - n_idx1)
        sgn_a = 1.0 if ang_to_end > 0 else (-1.0 if ang_to_end < 0 else 0.0)
        sgn_d = 1.0 if d_rad > 0 else (-1.0 if d_rad < 0 else 0.0)
        if sgn_a == sgn_d and sgn_a != 0.0:
            abs_a = abs(ang_to_end)
            if abs_a - abs(d_rad * 0.5) < EPS:
                # Segment 1: straight along n_idx1, Segment 2: circular arc to p2
                c_len = abs(vec_z / d_htan)
                s_len = vec_x - c_len
                xm = x1 + s_len * ncos1
                zm = z1 + s_len * nsin1
                h1, k1 = ncos1, nsin1
                if abs(h1) >= 0.5 and abs(k1) >= 0.5:
                    r1 = (h1 * z1 - k1 * x1) / h1 / h1
                    t_start1 = x1 / h1
                    t_end1 = xm / h1
                else:
                    _, _, _, cos2a, _, _ = _mtr_angle_props(n_idx1 + n_idx1)
                    r1 = (h1 * z1 - k1 * x1) / cos2a
                    t_start1 = (h1 * x1 - k1 * z1) / cos2a
                    t_end1 = (h1 * xm - k1 * zm) / cos2a
                st1 = True
                rev1 = t_start1 > t_end1

                r_signed = vec_z / (1.0 - d_cos)
                r2 = abs(r_signed)
                h2 = xm - r_signed * nsin1
                k2 = zm + r_signed * ncos1
                rev2 = vec_z < 0
                t_start2 = _mtr_t_bounds(xm, h2, zm, k2, r2)
                t_end2 = _mtr_t_bounds(x2, h2, z2, k2, r2, t_start2, rev2)
                st2 = False
            elif abs_a - abs(d_rad) < EPS:
                # Segment 1: circular arc from p1, Segment 2: straight along n_idx2
                ux = vec_x - vec_z / d_tan
                lx = ux * (1.0 + d_cos)
                lz = ux * d_sin
                xm = x1 + lx * ncos1 - lz * nsin1
                zm = z1 + lx * nsin1 + lz * ncos1

                r_signed = ux / d_htan
                r1 = abs(r_signed)
                h1 = x1 - r_signed * nsin1
                k1 = z1 + r_signed * ncos1
                st1 = False
                rev1 = vec_z < 0
                t_start1 = _mtr_t_bounds(x1, h1, z1, k1, r1)
                t_end1 = _mtr_t_bounds(xm, h1, zm, k1, r1, t_start1, rev1)

                h2, k2 = ncos2, nsin2
                if abs(h2) >= 0.5 and abs(k2) >= 0.5:
                    r2 = (h2 * zm - k2 * xm) / h2 / h2
                    t_start2 = xm / h2
                    t_end2 = x2 / h2
                else:
                    _, _, _, cos2b, _, _ = _mtr_angle_props(n_idx2 + n_idx2)
                    r2 = (h2 * zm - k2 * xm) / cos2b
                    t_start2 = (h2 * xm - k2 * zm) / cos2b
                    t_end2 = (h2 * x2 - k2 * z2) / cos2b
                st2 = True
                rev2 = t_start2 > t_end2
            else:
                valid = False
        else:
            valid = False

    len1 = abs(t_end1 - t_start1)
    len2 = abs(t_end2 - t_start2)
    total_xz = len1 + len2

    if not valid or total_xz < 1e-3 or total_xz > dist * 8.0:
        # Degenerate fallback: straight line
        return [(p1x, y1, p1z), (p2x, y2, p2z)], math.hypot(dist, y2 - y1)

    def eval_pt(d):
        if d <= len1:
            t = t_start1 + (-d if rev1 else d)
            px, pz = _mtr_pos_xz(h1, k1, r1, t, st1)
        else:
            d2 = d - len1
            t = t_start2 + (-d2 if rev2 else d2)
            px, pz = _mtr_pos_xz(h2, k2, r2, t, st2)
        frac = d / total_xz if total_xz > 0 else 0.0
        yf = 0.5 - 0.5 * math.cos(math.pi * frac)
        return (px, y1 + (y2 - y1) * yf, pz)

    # Sample straight segments sparsely and curved arcs finely (~4-5 blocks per step)
    sample_ds = [0.0]
    if len1 > 0.1:
        n1 = max(1, min(12, int(len1 / 24))) if st1 else max(4, min(28, int(len1 / 4.5) + 1))
        for i in range(1, n1 + 1):
            sample_ds.append(len1 * (i / n1))
    if len2 > 0.1:
        n2 = max(1, min(12, int(len2 / 24))) if st2 else max(4, min(28, int(len2 / 4.5) + 1))
        for i in range(1, n2 + 1):
            sample_ds.append(len1 + len2 * (i / n2))
    if sample_ds[-1] < total_xz - 1e-6:
        sample_ds.append(total_xz)

    pts = [eval_pt(d) for d in sample_ds]
    return pts, math.hypot(total_xz, y2 - y1)


def simulate_hop_ms(segs, accel, decel):
    """Analytic MTR4 kinematics over [(length_m, speed_limit_kmh), ...] from v=0 to v=0."""
    a = max(0.25, float(accel or 1.0))
    d = max(0.25, float(decel or 1.3))
    n = len(segs)
    if n == 0:
        return 0
    lengths = [max(0.0, float(s[0])) for s in segs]
    vmaxs = [max(2.0, (float(s[1]) if s[1] and s[1] > 0 else 80.0) / 3.6) for s in segs]

    v_exit_max = [0.0] * n
    v_next_entry = 0.0
    for i in range(n - 1, -1, -1):
        v_exit_max[i] = min(vmaxs[i], v_next_entry)
        v_next_entry = min(vmaxs[i], math.sqrt(v_exit_max[i] * v_exit_max[i] + 2.0 * d * lengths[i]))

    v = 0.0
    total_t = 0.0
    for i in range(n):
        L = lengths[i]
        if L <= 1e-6:
            continue
        vm = vmaxs[i]
        ve = min(vm, v_exit_max[i])
        v = min(v, vm)
        vp2 = (2.0 * a * d * L + d * v * v + a * ve * ve) / (a + d)
        vp = math.sqrt(max(v * v, ve * ve, vp2))
        if vp >= vm:
            da = max(0.0, (vm * vm - v * v) / (2.0 * a))
            dd = max(0.0, (vm * vm - ve * ve) / (2.0 * d))
            dc = max(0.0, L - da - dd)
            total_t += max(0.0, (vm - v) / a) + dc / vm + max(0.0, (vm - ve) / d)
            v = ve
        else:
            v_reach = math.sqrt(v * v + 2.0 * a * L)
            if v_reach <= ve:
                total_t += (v_reach - v) / a
                v = v_reach
            else:
                total_t += max(0.0, (vp - v) / a) + max(0.0, (vp - ve) / d)
                v = ve
    return int(round(total_t * 1000.0))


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


def simplify_polyline_3d(pts, min_dist=0.35, sin_tol=0.012):
    """Merge nearly-collinear/duplicate 3D [x, z, y] route vertices while preserving curves & slopes."""
    if len(pts) <= 2:
        return pts
    out = [pts[0]]
    for pt in pts[1:]:
        dx = pt[0] - out[-1][0]
        dz = pt[1] - out[-1][1]
        dy = pt[2] - out[-1][2]
        if dx * dx + dz * dz + dy * dy < min_dist * min_dist:
            continue
        if len(out) >= 2:
            ax, az, ay = out[-2]
            bx, bz, by = out[-1]
            vx1, vz1, vy1 = bx - ax, bz - az, by - ay
            vx2, vz2, vy2 = pt[0] - bx, pt[1] - bz, pt[2] - by
            l1 = math.sqrt(vx1 * vx1 + vz1 * vz1 + vy1 * vy1)
            l2 = math.sqrt(vx2 * vx2 + vz2 * vz2 + vy2 * vy2)
            if l1 > 1e-6 and l2 > 1e-6:
                cx = vz1 * vy2 - vy1 * vz2
                cy = vy1 * vx2 - vx1 * vy2
                cz = vx1 * vz2 - vz1 * vx2
                cross = math.sqrt(cx * cx + cy * cy + cz * cz) / (l1 * l2)
                dot = (vx1 * vx2 + vz1 * vz2 + vy1 * vy2) / (l1 * l2)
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
        # Prefer exact bounding box containment (smallest area, matching MTR4 & extract_network.py),
        # then 4-block pad (smallest area), else nearest within 160 blocks.
        best_id, best_area = None, float("inf")
        for s in stations:
            if s["x1"] <= x <= s["x2"] and s["z1"] <= z <= s["z2"]:
                area = max(1, (s["x2"] - s["x1"]) * (s["z2"] - s["z1"]))
                if area < best_area:
                    best_area = area
                    best_id = s["id"]
        if best_id is not None:
            return best_id
        best_id, best_area = None, float("inf")
        for s in stations:
            if s["x1"] - 4 <= x <= s["x2"] + 4 and s["z1"] - 4 <= z <= s["z2"] + 4:
                area = max(1, (s["x2"] - s["x1"]) * (s["z2"] - s["z1"]))
                if area < best_area:
                    best_area = area
                    best_id = s["id"]
        if best_id is not None:
            return best_id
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
                        "id": d["id"],
                        "mx": mx, "mz": mz, "n1": n1, "n2": n2, "len": pf_len,
                        "dwellMs": int(d.get("dwellTime", 0) or 0),
                        "stationId": sid, "name": d.get("name", ""),
                    }
                except Exception:
                    pass

    # 3. MTR Rails (curved tessellation + rail graph for exact track distances & curved routes!)
    mtr_rails = []
    mtr_adj = {}         # (x,y,z) -> [(v, arc_len), ...]
    mtr_edge_pts = {}    # (u, v) -> [[x, z], ...] exact 2D curved polyline
    mtr_edge_pts3d = {}  # (u, v) -> [[x, z, y], ...] exact 3D curved polyline for 3D live trains!
    mtr_edge_len = {}    # (u, v) -> arc_len
    mtr_edge_speed = {}  # (u, v) -> speed_limit_kmh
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
                    sl1 = int(d.get("speedLimit1", 0) or 0)
                    sl2 = int(d.get("speedLimit2", 0) or 0)
                    fallback_sl = max(sl1, sl2, 80)
                    mtr_edge_len[(u, v)] = arc_len
                    mtr_edge_len[(v, u)] = arc_len
                    mtr_edge_speed[(u, v)] = sl1 if sl1 > 0 else fallback_sl
                    mtr_edge_speed[(v, u)] = sl2 if sl2 > 0 else fallback_sl
                    pts2d = [[round(p[0], 1), round(p[2], 1)] for p in pts]
                    pts3d = [[round(p[0], 1), round(p[2], 1), round(p[1], 1)] for p in pts]
                    mtr_edge_pts[(u, v)] = pts2d
                    mtr_edge_pts[(v, u)] = pts2d[::-1]
                    mtr_edge_pts3d[(u, v)] = pts3d
                    mtr_edge_pts3d[(v, u)] = pts3d[::-1]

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

    # 3b. MTR Depots & Sidings -> exact train car counts, car lengths, accel & decel per route!
    route_consist = {}  # routeIdHex -> (carCount, avgCarLen, accel_mps2, decel_mps2)
    depots_list = []
    dp_dir = os.path.join(mtr_base, "depots")
    if os.path.isdir(dp_dir):
        for r, _, fs in os.walk(dp_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    p1, p2 = d.get("position1", {}), d.get("position2", {})
                    depots_list.append({
                        "name": d.get("name", ""),
                        "x1": min(p1.get("x", 0), p2.get("x", 0)), "x2": max(p1.get("x", 0), p2.get("x", 0)),
                        "z1": min(p1.get("z", 0), p2.get("z", 0)), "z2": max(p1.get("z", 0), p2.get("z", 0)),
                        "routeIds": [format(int(rid) & ((1 << 64) - 1), "016X") for rid in d.get("routeIds", [])],
                        "path": d.get("path") or [],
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
                    acc = round(max(0.3, min(6.0, float(d.get("acceleration", 1.0e-6)) * 1e6)), 2)
                    dec = round(max(0.3, min(6.0, float(d.get("deceleration", 1.2e-6)) * 1e6)), 2)
                    for dep in depots_list:
                        if dep["x1"] - 2 <= mx <= dep["x2"] + 2 and dep["z1"] - 2 <= mz <= dep["z2"] + 2:
                            dep["consists"].append((len(vcars), avg_len, acc, dec))
                            break
                except Exception:
                    pass
    for dep in depots_list:
        if not dep["consists"]:
            continue
        best = max(dep["consists"], key=lambda x: (dep["consists"].count(x), x[0]))
        for rid in dep["routeIds"]:
            route_consist[rid] = best

    # 4. MTR Routes with per-hop inter-station distances, estimated travel times, and through-service links!
    raw_routes = []
    route_pf_ids_map = {}  # rid_hex -> [platformId, ...] (including hidden routes for depot path alignment)
    rt_dir = os.path.join(mtr_base, "routes")
    if os.path.isdir(rt_dir):
        for r, _, fs in os.walk(rt_dir):
            for fn in fs:
                try:
                    d = mp_decode(open(os.path.join(r, fn), "rb").read())
                    rid_raw = d.get("id", 0)
                    rid_hex = format(int(rid_raw) & ((1 << 64) - 1), "016X") if isinstance(rid_raw, int) else str(rid_raw)
                    pids = [pd["platformId"] for pd in d.get("routePlatformData", []) if pd.get("platformId") in platforms]
                    route_pf_ids_map[rid_hex] = pids
                    if not d.get("hidden") and len(pids) >= 2:
                        raw_routes.append((rid_hex, d, pids))
                except Exception:
                    pass

    # Build (from_pf_id, to_pf_id) -> [(arc_len, speedLimit_kmh), ...] from MTR4 precomputed depot paths
    depot_pf_pair_segs = {}
    for dep in depots_list:
        dpath = dep.get("path")
        rids = dep.get("routeIds")
        if not dpath or not rids:
            continue
        first_pids = route_pf_ids_map.get(rids[0])
        if not first_pids:
            continue
        prev_pf = first_pids[0]
        pf0_obj = platforms.get(prev_pf)
        cur_segs = [(pf0_obj["len"] * 0.5, 80)] if pf0_obj else []
        for seg in dpath:
            try:
                sp, ep = seg["startPosition"], seg["endPosition"]
                _, arc_len = tessellate_mtr_rail(
                    int(sp["x"]), int(sp["y"]), int(sp["z"]), seg.get("startAngle", ""),
                    int(ep["x"]), int(ep["y"]), int(ep["z"]), seg.get("endAngle", ""),
                    seg.get("shape", "QUADRATIC"),
                )
                sl = int(seg.get("speedLimit", 80) or 80)
                pf_id = seg.get("savedRailBaseId", 0)
                if pf_id != 0:
                    cur_segs.append((arc_len * 0.5, sl))
                    if (prev_pf, pf_id) not in depot_pf_pair_segs:
                        depot_pf_pair_segs[(prev_pf, pf_id)] = cur_segs
                    prev_pf = pf_id
                    cur_segs = [(arc_len * 0.5, sl)]
                else:
                    cur_segs.append((arc_len, sl))
            except Exception:
                pass

    routes = []
    visible_route_meta = {}  # rid_hex -> { pfIds, sids, lastDwellMs }
    for rid_hex, d, pids in raw_routes:
        try:
            pf_list = [platforms[pid] for pid in pids]
            stops = []
            route_pts = []
            cum_track = 0.0

            def push_pts(seq):
                for pt in seq:
                    if route_pts and route_pts[-1] == pt:
                        continue
                    route_pts.append(pt)

            def pf_mid_pt(pf_obj):
                return [round((pf_obj["n1"][0] + pf_obj["n2"][0]) * 0.5 + 0.5, 1),
                        round((pf_obj["n1"][2] + pf_obj["n2"][2]) * 0.5 + 0.5, 1),
                        round((pf_obj["n1"][1] + pf_obj["n2"][1]) * 0.5, 1)]

            def other_pf_node(pf_obj, node):
                if node == pf_obj["n1"]:
                    return pf_obj["n2"]
                if node == pf_obj["n2"]:
                    return pf_obj["n1"]
                return None

            # Pre-compute each hop path so stop 0 and every stop k align to exact platform midpoints!
            hop_results = []
            for idx in range(1, len(pf_list)):
                prev_pf = pf_list[idx - 1]
                pf = pf_list[idx]
                sid = pf["stationId"]
                straight_d = math.hypot(pf["mx"] - prev_pf["mx"], pf["mz"] - prev_pf["mz"])
                starts = [n for n in (prev_pf["n1"], prev_pf["n2"]) if n in mtr_adj]
                targets = {n for n in (pf["n1"], pf["n2"]) if n in mtr_adj}
                if not starts and prev_pf["stationId"] is not None:
                    starts = list(mtr_station_nodes.get(prev_pf["stationId"], ()))
                if not targets and sid is not None:
                    targets = set(mtr_station_nodes.get(sid, ()))
                best_d, node_path = dijkstra_rail_path(mtr_adj, mtr_edge_pts, starts, targets) if (starts and targets) else (None, [])
                hop_results.append((straight_d, best_d, node_path))

            # Stop 0: start at rear end of platform 0 -> exact platform midpoint (pi[0])!
            pf0 = pf_list[0]
            mid0 = pf_mid_pt(pf0)
            first_path = hop_results[0][2] if hop_results else []
            if len(first_path) >= 2:
                rear0 = other_pf_node(pf0, first_path[0])
                if rear0 is not None:
                    push_pts([[round(rear0[0] + 0.5, 1), round(rear0[2] + 0.5, 1), round(rear0[1], 1)]])
            push_pts([mid0])
            sid0 = pf0["stationId"]
            pf0_name = str(pf0.get("name") or "").strip()
            stop0 = {
                "sid": sid0,
                "name": stations[sid0]["name"] if sid0 is not None else f"({pf0['mx']},{pf0['mz']})",
                "x": pf0["mx"],
                "z": pf0["mz"],
                "trackDist": 0.0,
                "straightDist": 0.0,
                "cumDist": 0.0,
                "pi": max(0, len(route_pts) - 1),
            }
            if pf0_name:
                stop0["pf"] = pf0_name
            stops.append(stop0)

            t_mode = classify_mtr_mode(d.get("transportMode"))
            cars_n, car_len, acc_v, dec_v = route_consist.get(
                rid_hex,
                (1 if t_mode != 0 else 4, 6.0 if t_mode != 0 else 20.0, 1.0, 1.3),
            )
            est_durs = []

            for idx in range(1, len(pf_list)):
                prev_pf = pf_list[idx - 1]
                pf = pf_list[idx]
                sid = pf["stationId"]
                st_name = stations[sid]["name"] if sid is not None else f"({pf['mx']},{pf['mz']})"
                straight_d, best_d, node_path = hop_results[idx - 1]
                mid_cur = pf_mid_pt(pf)

                hop_raw = [pf_mid_pt(prev_pf)]
                if best_d is not None and len(node_path) >= 2:
                    track_d = best_d + 0.5 * (prev_pf["len"] + pf["len"])
                    if track_d < straight_d:
                        track_d = straight_d
                    for k in range(len(node_path) - 1):
                        ep = mtr_edge_pts3d.get((node_path[k], node_path[k + 1]))
                        if ep:
                            hop_raw.extend(ep)
                        else:
                            a_n, b_n = node_path[k], node_path[k + 1]
                            hop_raw.append([round(a_n[0] + 0.5, 1), round(a_n[2] + 0.5, 1), round(a_n[1], 1)])
                            hop_raw.append([round(b_n[0] + 0.5, 1), round(b_n[2] + 0.5, 1), round(b_n[1], 1)])
                    hop_raw.append(mid_cur)
                else:
                    track_d = straight_d
                    hop_raw.append(mid_cur)

                # Estimate exact hop travel time (ms): prefer MTR4 precomputed depot path, fallback to rail speed limits
                depot_segs = depot_pf_pair_segs.get((prev_pf["id"], pf["id"]))
                if depot_segs:
                    hop_ms = simulate_hop_ms(depot_segs, acc_v, dec_v)
                elif best_d is not None and len(node_path) >= 2:
                    fallback_segs = [(prev_pf["len"] * 0.5, 80)]
                    for k in range(len(node_path) - 1):
                        edge_k = (node_path[k], node_path[k + 1])
                        el = mtr_edge_len.get(edge_k, 0.0)
                        esl = mtr_edge_speed.get(edge_k, 80)
                        if el > 0:
                            fallback_segs.append((el, esl))
                    fallback_segs.append((pf["len"] * 0.5, 80))
                    hop_ms = simulate_hop_ms(fallback_segs, acc_v, dec_v)
                else:
                    default_kmh = 20.0 if t_mode == 1 else (40.0 if t_mode == 2 else 80.0)
                    hop_ms = simulate_hop_ms([(track_d, default_kmh)], acc_v, dec_v)
                est_durs.append(hop_ms)

                push_pts(simplify_polyline_3d(hop_raw))
                pi_cur = max(0, len(route_pts) - 1)
                cum_track += track_d
                pf_name = str(pf.get("name") or "").strip()
                stop_obj = {
                    "sid": sid,
                    "name": st_name,
                    "x": pf["mx"],
                    "z": pf["mz"],
                    "trackDist": round(track_d, 1),
                    "straightDist": round(straight_d, 1),
                    "cumDist": round(cum_track, 1),
                    "pi": pi_cur,
                }
                if pf_name:
                    stop_obj["pf"] = pf_name
                stops.append(stop_obj)

                # On final terminus, extend route_pts to far end of final platform (keeping stops[-1].pi at midpoint!)
                if idx == len(pf_list) - 1 and len(node_path) >= 2:
                    far_end = other_pf_node(pf, node_path[-1])
                    if far_end is not None:
                        push_pts([[round(far_end[0] + 0.5, 1), round(far_end[2] + 0.5, 1), round(far_end[1], 1)]])

            if len(route_pts) < 2:
                route_pts = [[s["x"], s["z"], stations[s["sid"]]["cy"] if s["sid"] is not None else 70] for s in stops]
                for s_idx, s in enumerate(stops):
                    s["pi"] = s_idx
            dwells = [pf["dwellMs"] for pf in pf_list]
            routes.append({
                "id": rid_hex,
                "name": d.get("name", ""),
                "number": d.get("routeNumber", ""),
                "color": f"#{(d.get('color', 0) & 0xFFFFFF):06x}",
                "mode": t_mode,
                "cars": cars_n,
                "carLen": car_len,
                "accel": acc_v,
                "decel": dec_v,
                "totalDist": round(cum_track, 1),
                "estDurs": est_durs,
                "dwells": dwells,
                "pts": route_pts,
                "stops": stops,
            })
            visible_route_meta[rid_hex] = {
                "pfIds": pids,
                "sids": [s["sid"] for s in stops],
                "lastDwellMs": dwells[-1] if dwells else 0,
            }
        except Exception:
            pass
    routes.sort(key=lambda rt: rt["name"])

    # 4b. Auto-detect same-train through-service / service-type change (種別変更) links from MTR4 depot chains!
    through_links = []
    seen_through = set()
    for dep in depots_list:
        rids = dep.get("routeIds") or []
        for i in range(len(rids) - 1):
            a_id, b_id = rids[i], rids[i + 1]
            if a_id == b_id or (a_id, b_id) in seen_through:
                continue
            ma = visible_route_meta.get(a_id)
            mb = visible_route_meta.get(b_id)
            if not ma or not mb:
                continue
            # Must share the exact same physical junction platform (same train continues without turnaround!)
            if ma["pfIds"][-1] != mb["pfIds"][0]:
                continue
            sa, sb = ma["sids"], mb["sids"]
            if len(sa) < 2 or len(sb) < 2:
                continue
            junction_sid = sa[-1]
            if junction_sid is None or junction_sid != sb[0]:
                continue
            # Exclude terminus turnarounds (immediate backtrack to previous station)
            if sa[-2] == sb[1]:
                continue
            # Exclude reverse-direction turnarounds whose stop sets heavily overlap (allow circular loops!)
            set_a = {s for s in sa[:-1] if s is not None}
            set_b = {s for s in sb[1:] if s is not None}
            is_circular_b = (sb[0] == sb[-1])
            overlap = set_a & set_b
            min_side = min(len(set_a), len(set_b))
            if not is_circular_b and min_side > 0 and len(overlap) * 2 >= min_side:
                continue
            seen_through.add((a_id, b_id))
            through_links.append({
                "fromId": a_id,
                "toId": b_id,
                "stationId": junction_sid,
                "dwellMs": ma["lastDwellMs"],
            })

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
    fields = {
        "stations": stations,
        "createStations": create_stations,
        "routes": routes,
        "throughLinks": through_links,
        "mtrRails": mtr_rails,
        "mtrStationGraph": mtr_station_graph,
        "createRails": create_rails,
        "createStationGraph": create_station_graph,
        "depthCounts": depth_counts,
        "ftbClaims": ftb_claims,
    }
    prev_generated = None
    prev_text = None
    if os.path.isfile(out_path):
        try:
            prev_text = open(out_path, encoding="utf-8").read()
            prev_obj = json.loads(prev_text)
            if isinstance(prev_obj, dict) and isinstance(prev_obj.get("generatedAt"), str):
                prev_generated = prev_obj["generatedAt"]
        except Exception:
            prev_generated = None
            prev_text = None
    now_str = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    payload = {"generatedAt": prev_generated or now_str, **fields}
    serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    overlay_changed = serialized != (prev_text or "")
    if overlay_changed and prev_generated:
        payload["generatedAt"] = now_str
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    if overlay_changed:
        with open(out_path + ".tmp", "w", encoding="utf-8") as f:
            f.write(serialized)
        os.replace(out_path + ".tmp", out_path)
    dt = time.monotonic() - t0
    print(
        f"[extract_overlay] Done in {dt:.2f}s -> MTR stations={len(stations)}, routes={len(routes)}, "
        f"throughLinks={len(through_links)}, mtrRails={raw_mtr_count}->{len(mtr_rails)} segs, "
        f"mtrGraphEdges={len(mtr_station_graph)}, Create stations={len(create_stations)}, "
        f"createRails={len(create_rails)} segs, createGraphEdges={len(create_station_graph)}, ftb={len(ftb_claims)}",
        flush=True,
    )


if __name__ == "__main__":
    main()
