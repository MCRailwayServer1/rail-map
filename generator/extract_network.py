#!/usr/bin/env python3
"""
MTR 4 Physical Rail Network & Route Topology Extractor (`/data/network.json`, schemaVersion 1).

Reads MTR 4 MessagePack saved data (stations, platforms, rails, sidings, depots, routes)
strictly READ-ONLY and produces a clean, lossless physical railway network graph:
  - Exact 3D integer-coordinate nodes (`n:{x},{y},{z}`) — never merged by proximity
  - Physical rail edges with curve geometry, arc length, directional speed limits & traversability,
    tangent angles, turnback/signal/platform/siding flags
  - Persistent 64-bit hex IDs for stations, platforms, sidings, depots, and routes (including hidden)
  - Per-route platform sequences and directed edge sequences, distinguishing `depot_precomputed`,
    `estimated` (angle- & direction-aware Dijkstra), `mixed`, and `unresolved`
  - Usage references (`usedByRouteIds`, `usedBySidingPullOutIds`, `usedBySidingPullInIds`) without
    guessing legal ownership of shared, deadhead, or unused tracks.
"""
import argparse
import heapq
import json
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import extract_overlay as eo

SCHEMA_VERSION = 1

# Exact opposite compass directions for MTR 4's 16-way tangent angles
OPPOSITE_ANGLE = {
    "N": "S", "S": "N",
    "E": "W", "W": "E",
    "NE": "SW", "SW": "NE",
    "NW": "SE", "SE": "NW",
    "NNE": "SSW", "SSW": "NNE",
    "NNW": "SSE", "SSE": "NNW",
    "ENE": "WSW", "WSW": "ENE",
    "ESE": "WNW", "WNW": "ESE",
}


def hex_id(raw_id) -> str:
    """Convert MTR 4 signed 64-bit integer ID into a stable 16-char uppercase hex string."""
    if isinstance(raw_id, int):
        return format(raw_id & ((1 << 64) - 1), "016X")
    s = str(raw_id or "").strip()
    if s and (s.lstrip("-").isdigit()):
        return format(int(s) & ((1 << 64) - 1), "016X")
    return s.upper()


def node_id_for(pos) -> str:
    return f"n:{pos[0]},{pos[1]},{pos[2]}"


def _pos_tuple(p) -> tuple[int, int, int]:
    return (int(p.get("x", 0)), int(p.get("y", 0)), int(p.get("z", 0)))


def _fmt_color(c) -> str:
    try:
        return f"#{int(c) & 0xFFFFFF:06X}"
    except Exception:
        return "#38BDF8"


def _normalize_mode(tm) -> str:
    s = str(tm or "TRAIN").strip().upper()
    return s if s in ("TRAIN", "CABLE_CAR", "BOAT", "AIRPLANE") else "TRAIN"


def _load_msgpack_dir(dir_path: str) -> list[dict]:
    out = []
    if not os.path.isdir(dir_path):
        return out
    for r, _, fs in os.walk(dir_path):
        for fn in sorted(fs):
            p = os.path.join(r, fn)
            try:
                obj = eo.mp_decode(open(p, "rb").read())
                if isinstance(obj, dict):
                    out.append(obj)
            except Exception:
                pass
    return out


def _can_continue_angle(in_ang: str, out_ang: str, allow_turnback: bool = False) -> bool:
    """
    In MTR 4, a rail segment enters node N along tangent angle `in_ang` (its angle at N)
    and can smoothly continue onto an outgoing rail at N whose angle at N is OPPOSITE_ANGLE[in_ang].
    When `allow_turnback` is True (turnback rail), reversal onto the same angle is permitted.
    If angle metadata is empty/unknown, fall back to permissive traversal.
    """
    if not in_ang or not out_ang:
        return True
    opp = OPPOSITE_ANGLE.get(in_ang)
    if opp is None:
        return True
    if out_ang == opp:
        return True
    if allow_turnback and out_ang == in_ang:
        return True
    return False


def _find_directed_path(
    adj_by_node: dict[str, list[dict]],
    edge_by_id: dict[str, dict],
    start_pf: dict,
    end_pf: dict,
    mode: str,
) -> tuple[list[dict], float] | None:
    """
    Direction- and tangent-angle-aware Dijkstra from `start_pf` to `end_pf` on the physical rail graph.
    - Never merges distinct (x, y, z) nodes (grade separations stay strictly isolated).
    - Respects directional speed limits (`allowUV` / `allowVU`).
    - Enforces MTR 4 16-compass tangent continuity at every turnout/switch unless `canTurnBack` is set.
    Returns `(steps, total_length)` where `steps = [{"edgeId": ..., "dir": "uv"|"vu"}, ...]`, or None.
    """
    if not start_pf or not end_pf:
        return None
    start_eid = start_pf.get("edgeId")
    end_eid = end_pf.get("edgeId")
    if not start_eid or not end_eid or start_eid not in edge_by_id or end_eid not in edge_by_id:
        return None
    if start_eid == end_eid:
        return ([], 0.0)

    se = edge_by_id[start_eid]
    ee = edge_by_id[end_eid]
    # State: (node_id, arrive_angle_at_node, prev_edge_can_turnback)
    dist_map: dict[tuple[str, str, bool], float] = {}
    prev_map: dict[tuple[str, str, bool], tuple[tuple[str, str, bool] | None, str, str, float]] = {}
    pq: list[tuple[float, str, str, bool]] = []

    # Train can depart start platform in whichever direction(s) the platform rail allows
    if se["allowUV"]:
        st = (se["v"], se["angV"], bool(se["flags"]["canTurnBack"]))
        dist_map[st] = 0.0
        prev_map[st] = (None, start_eid, "uv", 0.0)
        heapq.heappush(pq, (0.0, st[0], st[1], st[2]))
    if se["allowVU"]:
        st = (se["u"], se["angU"], bool(se["flags"]["canTurnBack"]))
        dist_map[st] = 0.0
        prev_map[st] = (None, start_eid, "vu", 0.0)
        heapq.heappush(pq, (0.0, st[0], st[1], st[2]))

    goal_state = None
    goal_step = None
    visited = set()

    while pq:
        cost, cur_node, in_ang, prev_tb = heapq.heappop(pq)
        st = (cur_node, in_ang, prev_tb)
        if st in visited:
            continue
        visited.add(st)

        for out in adj_by_node.get(cur_node, ()):
            eid = out["edgeId"]
            if out["mode"] != mode:
                continue
            if not out["allowed"]:
                continue
            if not _can_continue_angle(in_ang, out["startAng"], allow_turnback=prev_tb):
                continue

            next_cost = cost + out["length"]
            if eid == end_eid:
                goal_state = st
                goal_step = (eid, out["dir"], out["length"])
                break

            nst = (out["toNode"], out["endAng"], out["canTurnBack"])
            if next_cost < dist_map.get(nst, float("inf")):
                dist_map[nst] = next_cost
                prev_map[nst] = (st, eid, out["dir"], out["length"])
                heapq.heappush(pq, (next_cost, nst[0], nst[1], nst[2]))
        if goal_state is not None:
            break

    if goal_state is None or goal_step is None:
        return None

    # Reconstruct edge sequence excluding start platform itself, including intermediate rails + end platform
    steps_rev = [{"edgeId": goal_step[0], "dir": goal_step[1]}]
    total_len = goal_step[2]
    cur = goal_state
    while cur in prev_map:
        p_state, eid, d, elen = prev_map[cur]
        if p_state is None:
            # Start platform edge
            break
        steps_rev.append({"edgeId": eid, "dir": d})
        total_len += elen
        cur = p_state
    steps_rev.reverse()
    return (steps_rev, round(total_len, 2))


def _match_precomputed_segment_to_edge(
    seg: dict,
    edges_by_pair: dict[tuple[tuple[int, int, int], tuple[int, int, int]], list[dict]],
) -> tuple[str, str, float] | None:
    """Match a single MTR4 precomputed path segment to a physical edge ID and direction ('uv' | 'vu')."""
    sp = seg.get("startPosition")
    ep = seg.get("endPosition")
    if not isinstance(sp, dict) or not isinstance(ep, dict):
        return None
    p1 = _pos_tuple(sp)
    p2 = _pos_tuple(ep)
    if p1 == p2:
        return None
    canon = (p1, p2) if p1 <= p2 else (p2, p1)
    cands = edges_by_pair.get(canon)
    if not cands:
        return None
    direction = "uv" if p1 <= p2 else "vu"
    s_ang = str(seg.get("startAngle") or "")
    e_ang = str(seg.get("endAngle") or "")
    if len(cands) == 1:
        ed = cands[0]
        return (ed["id"], direction, ed["length"])
    # Disambiguate parallel rails sharing the exact same endpoints using angles & shape
    shape = str(seg.get("shape") or "")
    for ed in cands:
        eu_ang = ed["angU"] if direction == "uv" else ed["angV"]
        ev_ang = ed["angV"] if direction == "uv" else ed["angU"]
        if (not s_ang or eu_ang == s_ang) and (not e_ang or ev_ang == e_ang):
            if not shape or ed["shape"] == shape:
                return (ed["id"], direction, ed["length"])
    ed = cands[0]
    return (ed["id"], direction, ed["length"])


def _extract_siding_path(
    raw_segs: list[dict],
    edges_by_pair: dict[tuple[tuple[int, int, int], tuple[int, int, int]], list[dict]],
) -> dict:
    if not raw_segs:
        return {"source": "none", "length": 0.0, "steps": []}
    steps = []
    total_len = 0.0
    matched_all = True
    for seg in raw_segs:
        m = _match_precomputed_segment_to_edge(seg, edges_by_pair)
        if m is None:
            matched_all = False
            continue
        eid, d, elen = m
        steps.append({"edgeId": eid, "dir": d})
        total_len += elen
    source = "siding_precomputed" if (steps and matched_all) else ("siding_partial" if steps else "unresolved")
    return {"source": source, "length": round(total_len, 2), "steps": steps}


def build_network_from_records(
    raw_stations: list[dict],
    raw_platforms: list[dict],
    raw_rails: list[dict],
    raw_sidings: list[dict],
    raw_depots: list[dict],
    raw_routes: list[dict],
    *,
    dimension: str = "minecraft:overworld",
    generated_at: str | None = None,
) -> dict:
    """
    Pure builder converting raw MTR 4 decoded dicts into the `/data/network.json` v1 payload.
    Deterministic and side-effect-free for straightforward unit testing.
    """
    # 1. Stations (match overlay.py sorting so overlayStationId stays consistent!)
    st_records = []
    for d in raw_stations:
        p1, p2 = d.get("position1", {}), d.get("position2", {})
        x1, x2 = min(int(p1.get("x", 0)), int(p2.get("x", 0))), max(int(p1.get("x", 0)), int(p2.get("x", 0)))
        z1, z2 = min(int(p1.get("z", 0)), int(p2.get("z", 0))), max(int(p1.get("z", 0)), int(p2.get("z", 0)))
        st_records.append({
            "id": hex_id(d.get("id", 0)),
            "name": str(d.get("name", "")),
            "color": _fmt_color(d.get("color", 0)),
            "mode": _normalize_mode(d.get("transportMode")),
            "bounds": {"x1": x1, "x2": x2, "z1": z1, "z2": z2},
            "cx": (x1 + x2) * 0.5,
            "cz": (z1 + z2) * 0.5,
        })
    st_records.sort(key=lambda s: (s["name"], s["id"]))
    stations = []
    station_by_id = {}
    for idx, s in enumerate(st_records):
        st_obj = {
            "id": s["id"],
            "overlayId": idx,
            "name": s["name"],
            "color": s["color"],
            "mode": s["mode"],
            "bounds": s["bounds"],
            "platformIds": [],
        }
        stations.append(st_obj)
        station_by_id[s["id"]] = st_obj

    def find_station_id_for_point(mx: float, mz: float) -> str | None:
        best_id = None
        best_area = float("inf")
        for s in st_records:
            b = s["bounds"]
            if b["x1"] <= mx <= b["x2"] and b["z1"] <= mz <= b["z2"]:
                area = max(1, (b["x2"] - b["x1"]) * (b["z2"] - b["z1"]))
                if area < best_area:
                    best_area = area
                    best_id = s["id"]
        if best_id is not None:
            return best_id
        best_d = 120.0
        for s in st_records:
            dist = math.hypot(mx - s["cx"], mz - s["cz"])
            if dist < best_d:
                best_d = dist
                best_id = s["id"]
        return best_id

    # 2. Physical Rail Edges & Exact 3D Nodes
    nodes_map: dict[str, dict] = {}
    edges: list[dict] = []
    edges_by_pair: dict[tuple[tuple[int, int, int], tuple[int, int, int]], list[dict]] = {}

    def ensure_node(pos: tuple[int, int, int]) -> str:
        nid = node_id_for(pos)
        if nid not in nodes_map:
            nodes_map[nid] = {"id": nid, "x": pos[0], "y": pos[1], "z": pos[2], "edgeIds": []}
        return nid

    # Sort raw rails deterministically before assigning IDs (important if duplicate endpoints exist)
    prepped_rails = []
    for d in raw_rails:
        p1 = _pos_tuple(d.get("position1", {}))
        p2 = _pos_tuple(d.get("position2", {}))
        if p1 == p2:
            continue
        ang1 = str(d.get("angle1") or "")
        ang2 = str(d.get("angle2") or "")
        sl1 = int(d.get("speedLimit1", 0) or 0)
        sl2 = int(d.get("speedLimit2", 0) or 0)
        if p1 > p2:
            p1, p2 = p2, p1
            ang1, ang2 = ang2, ang1
            sl1, sl2 = sl2, sl1
        shape = str(d.get("shape") or "QUADRATIC")
        vrad = float(d.get("verticalRadius", 0.0) or 0.0)
        mode = _normalize_mode(d.get("transportMode"))
        prepped_rails.append((p1, p2, ang1, ang2, shape, vrad, sl1, sl2, mode, d))

    prepped_rails.sort(key=lambda r: (r[0], r[1], r[2], r[3], r[4], r[6], r[7]))
    pair_counter: dict[tuple[tuple[int, int, int], tuple[int, int, int]], int] = {}

    for p1, p2, ang1, ang2, shape, vrad, sl1, sl2, mode, d in prepped_rails:
        u_id = ensure_node(p1)
        v_id = ensure_node(p2)
        pair = (p1, p2)
        cnt = pair_counter.get(pair, 0) + 1
        pair_counter[pair] = cnt
        base_eid = f"e:{p1[0]},{p1[1]},{p1[2]}~{p2[0]},{p2[1]},{p2[2]}"
        eid = base_eid if cnt == 1 else f"{base_eid}#{cnt}"

        pts_raw, arc_len = eo.tessellate_mtr_rail(
            p1[0], p1[1], p1[2], ang1, p2[0], p2[1], p2[2], ang2, shape
        )
        pts = [[round(pt[0], 1), round(pt[1], 1), round(pt[2], 1)] for pt in pts_raw]

        edge_obj = {
            "id": eid,
            "u": u_id,
            "v": v_id,
            "angU": ang1,
            "angV": ang2,
            "shape": shape,
            "verticalRadius": round(vrad, 2),
            "length": round(arc_len, 2),
            "speedUV": sl1,
            "speedVU": sl2,
            "allowUV": sl1 > 0,
            "allowVU": sl2 > 0,
            "mode": mode,
            "flags": {
                "isPlatform": bool(d.get("isPlatform", False)),
                "isSiding": bool(d.get("isSiding", False)),
                "canTurnBack": bool(d.get("canTurnBack", False)),
                "canAccelerate": bool(d.get("canAccelerate", True)),
                "canHaveSignal": bool(d.get("canHaveSignal", False)),
                "canConnectRemotely": bool(d.get("canConnectRemotely", False)),
            },
            "signalColors": [int(c) for c in (d.get("signalColors") or [])],
            "styles": [str(s) for s in (d.get("styles") or [])],
            "platformId": None,
            "sidingId": None,
            "usedByRouteIds": [],
            "usedBySidingPullOutIds": [],
            "usedBySidingPullInIds": [],
            "pts": pts,
        }
        edges.append(edge_obj)
        edges_by_pair.setdefault(pair, []).append(edge_obj)
        nodes_map[u_id]["edgeIds"].append(eid)
        nodes_map[v_id]["edgeIds"].append(eid)

    edge_by_id = {e["id"]: e for e in edges}

    # Build directed adjacency for angle- & direction-aware fallback routing
    adj_by_node: dict[str, list[dict]] = {}
    for e in edges:
        adj_by_node.setdefault(e["u"], []).append({
            "edgeId": e["id"],
            "dir": "uv",
            "toNode": e["v"],
            "startAng": e["angU"],
            "endAng": e["angV"],
            "length": e["length"],
            "allowed": e["allowUV"],
            "canTurnBack": e["flags"]["canTurnBack"],
            "mode": e["mode"],
        })
        adj_by_node.setdefault(e["v"], []).append({
            "edgeId": e["id"],
            "dir": "vu",
            "toNode": e["u"],
            "startAng": e["angV"],
            "endAng": e["angU"],
            "length": e["length"],
            "allowed": e["allowVU"],
            "canTurnBack": e["flags"]["canTurnBack"],
            "mode": e["mode"],
        })

    def match_saved_rail_edge(p1: tuple[int, int, int], p2: tuple[int, int, int], prefer_flag: str) -> str | None:
        canon = (p1, p2) if p1 <= p2 else (p2, p1)
        cands = edges_by_pair.get(canon)
        if not cands:
            return None
        for ed in cands:
            if ed["flags"].get(prefer_flag):
                return ed["id"]
        return cands[0]["id"]

    # 3. Platforms (persistent hex ID, station link, exact endpoints & rail edge)
    platforms: list[dict] = []
    platform_by_id: dict[str, dict] = {}
    for d in sorted(raw_platforms, key=lambda x: hex_id(x.get("id", 0))):
        pid = hex_id(d.get("id", 0))
        p1 = _pos_tuple(d.get("position1", {}))
        p2 = _pos_tuple(d.get("position2", {}))
        mx, mz = (p1[0] + p2[0]) * 0.5, (p1[2] + p2[2]) * 0.5
        st_id = find_station_id_for_point(mx, mz)
        ov_st_id = station_by_id[st_id]["overlayId"] if st_id and st_id in station_by_id else None
        eid = match_saved_rail_edge(p1, p2, "isPlatform")
        u_id = node_id_for(p1) if node_id_for(p1) in nodes_map else ensure_node(p1)
        v_id = node_id_for(p2) if node_id_for(p2) in nodes_map else ensure_node(p2)
        pf_len = round(math.hypot(p2[0] - p1[0], p2[2] - p1[2]), 2)
        if eid and eid in edge_by_id:
            edge_by_id[eid]["platformId"] = pid
            pf_len = edge_by_id[eid]["length"]
        pf_obj = {
            "id": pid,
            "name": str(d.get("name", "")),
            "stationId": st_id,
            "overlayStationId": ov_st_id,
            "mode": _normalize_mode(d.get("transportMode")),
            "dwellMs": int(d.get("dwellTime", 0) or 0),
            "length": pf_len,
            "u": u_id,
            "v": v_id,
            "edgeId": eid,
            "routeIds": [],
        }
        platforms.append(pf_obj)
        platform_by_id[pid] = pf_obj
        if st_id and st_id in station_by_id:
            station_by_id[st_id]["platformIds"].append(pid)

    # 4. Depots
    depots: list[dict] = []
    depot_by_id: dict[str, dict] = {}
    depot_raw_paths: dict[str, list[dict]] = {}
    route_to_depots: dict[str, list[str]] = {}
    for d in sorted(raw_depots, key=lambda x: (str(x.get("name", "")), hex_id(x.get("id", 0)))):
        did = hex_id(d.get("id", 0))
        p1, p2 = d.get("position1", {}), d.get("position2", {})
        x1, x2 = min(int(p1.get("x", 0)), int(p2.get("x", 0))), max(int(p1.get("x", 0)), int(p2.get("x", 0)))
        z1, z2 = min(int(p1.get("z", 0)), int(p2.get("z", 0))), max(int(p1.get("z", 0)), int(p2.get("z", 0)))
        rids = [hex_id(rid) for rid in (d.get("routeIds") or [])]
        dpath = d.get("path") or []
        dep_obj = {
            "id": did,
            "name": str(d.get("name", "")),
            "color": _fmt_color(d.get("color", 0)),
            "mode": _normalize_mode(d.get("transportMode")),
            "bounds": {"x1": x1, "x2": x2, "z1": z1, "z2": z2},
            "routeIds": rids,
            "sidingIds": [],
            "lastGeneratedStatus": str(d.get("lastGeneratedStatus") or "NONE"),
            "hasPrecomputedPath": len(dpath) > 0,
        }
        depots.append(dep_obj)
        depot_by_id[did] = dep_obj
        depot_raw_paths[did] = dpath
        for rid in rids:
            route_to_depots.setdefault(rid, []).append(did)

    # 5. Sidings (linked to depot, exact rail edge, and pull-out / pull-in precomputed paths)
    sidings: list[dict] = []
    for d in sorted(raw_sidings, key=lambda x: hex_id(x.get("id", 0))):
        sid_hex = hex_id(d.get("id", 0))
        p1 = _pos_tuple(d.get("position1", {}))
        p2 = _pos_tuple(d.get("position2", {}))
        mx, mz = (p1[0] + p2[0]) * 0.5, (p1[2] + p2[2]) * 0.5
        dep_id = None
        for dep in depots:
            b = dep["bounds"]
            if b["x1"] - 2 <= mx <= b["x2"] + 2 and b["z1"] - 2 <= mz <= b["z2"] + 2:
                dep_id = dep["id"]
                dep["sidingIds"].append(sid_hex)
                break
        eid = match_saved_rail_edge(p1, p2, "isSiding")
        u_id = node_id_for(p1) if node_id_for(p1) in nodes_map else ensure_node(p1)
        v_id = node_id_for(p2) if node_id_for(p2) in nodes_map else ensure_node(p2)
        if eid and eid in edge_by_id:
            edge_by_id[eid]["sidingId"] = sid_hex

        vcars = d.get("vehicleCars") or []
        avg_len = round(sum(float(c.get("length", 20.0)) for c in vcars) / len(vcars), 1) if vcars else 0.0
        acc = round(max(0.0, float(d.get("acceleration", 0.0) or 0.0) * 1e6), 2)
        dec = round(max(0.0, float(d.get("deceleration", 0.0) or 0.0) * 1e6), 2)

        pull_out = _extract_siding_path(d.get("pathSidingToMainRoute") or [], edges_by_pair)
        pull_in = _extract_siding_path(d.get("pathMainRouteToSiding") or [], edges_by_pair)
        for stp in pull_out["steps"]:
            eobj = edge_by_id.get(stp["edgeId"])
            if eobj and sid_hex not in eobj["usedBySidingPullOutIds"]:
                eobj["usedBySidingPullOutIds"].append(sid_hex)
        for stp in pull_in["steps"]:
            eobj = edge_by_id.get(stp["edgeId"])
            if eobj and sid_hex not in eobj["usedBySidingPullInIds"]:
                eobj["usedBySidingPullInIds"].append(sid_hex)

        sd_len = round(float(d.get("railLength", 0.0) or 0.0), 2)
        if sd_len <= 0 and eid and eid in edge_by_id:
            sd_len = edge_by_id[eid]["length"]

        sidings.append({
            "id": sid_hex,
            "name": str(d.get("name", "")),
            "depotId": dep_id,
            "mode": _normalize_mode(d.get("transportMode")),
            "length": sd_len,
            "maxVehicles": int(d.get("maxVehicles", 0) or 0),
            "carCount": len(vcars),
            "avgCarLen": avg_len,
            "accelMps2": acc,
            "decelMps2": dec,
            "u": u_id,
            "v": v_id,
            "edgeId": eid,
            "pullOut": pull_out,
            "pullIn": pull_in,
        })

    # 6. Pre-index MTR4 depot precomputed paths -> per-depot and global (from_pf, to_pf) -> (steps, length)
    raw_route_pids: dict[str, list[str]] = {}
    for d in raw_routes:
        rid = hex_id(d.get("id", 0))
        pids = [hex_id(pd.get("platformId", 0)) for pd in (d.get("routePlatformData") or []) if hex_id(pd.get("platformId", 0)) in platform_by_id]
        raw_route_pids[rid] = pids

    depot_pair_paths: dict[str, dict[tuple[str, str], tuple[list[dict], float]]] = {}

    for dep in depots:
        did = dep["id"]
        dpath = depot_raw_paths.get(did) or []
        rids = dep["routeIds"]
        if not dpath or not rids:
            continue
        first_pids = raw_route_pids.get(rids[0]) or []
        if not first_pids:
            continue
        prev_pf = first_pids[0]
        cur_steps: list[dict] = []
        cur_len = 0.0
        cur_ok = True
        pair_map: dict[tuple[str, str], tuple[list[dict], float]] = {}

        for seg in dpath:
            m = _match_precomputed_segment_to_edge(seg, edges_by_pair)
            pf_raw = seg.get("savedRailBaseId", 0)
            pf_hex = hex_id(pf_raw) if pf_raw else None
            if m is None:
                cur_ok = False
            else:
                eid, direction, elen = m
                cur_steps.append({"edgeId": eid, "dir": direction})
                cur_len += elen

            if pf_hex and pf_hex in platform_by_id:
                if cur_ok and cur_steps:
                    # Only record when starting from a distinct platform (or circular self-loop with >1 edge)
                    if prev_pf != pf_hex or len(cur_steps) > 1:
                        key = (prev_pf, pf_hex)
                        if key not in pair_map:
                            pair_map[key] = (list(cur_steps), round(cur_len, 2))
                prev_pf = pf_hex
                cur_steps = []
                cur_len = 0.0
                cur_ok = True

        depot_pair_paths[did] = pair_map

    # 7. Routes (all routes including hidden/deadhead, with precomputed vs estimated hop attribution)
    routes: list[dict] = []
    source_counts = {"depot_precomputed": 0, "mixed": 0, "estimated": 0, "unresolved": 0}

    for d in sorted(raw_routes, key=lambda x: (str(x.get("name", "")), hex_id(x.get("id", 0)))):
        rid = hex_id(d.get("id", 0))
        mode = _normalize_mode(d.get("transportMode"))
        circular = str(d.get("circularState") or "NONE").upper()
        dep_ids = route_to_depots.get(rid, [])
        pf_entries = []
        for idx_p, pd in enumerate(d.get("routePlatformData") or []):
            pid = hex_id(pd.get("platformId", 0))
            pf = platform_by_id.get(pid)
            if not pf:
                continue
            pf_entries.append({
                "index": len(pf_entries),
                "platformId": pid,
                "stationId": pf["stationId"],
                "customDestination": str(pd.get("customDestination") or ""),
            })
            if rid not in pf["routeIds"]:
                pf["routeIds"].append(rid)

        # Build consecutive hop pairs (including closing hop for circular routes whose
        # platform list does not already repeat the starting platform at the end)
        hop_pairs: list[tuple[int, int]] = [(i, i + 1) for i in range(len(pf_entries) - 1)]
        if (
            circular in ("CLOCKWISE", "ANTICLOCKWISE")
            and len(pf_entries) >= 2
            and pf_entries[-1]["platformId"] != pf_entries[0]["platformId"]
        ):
            hop_pairs.append((len(pf_entries) - 1, 0))

        hops = []
        used_edge_set: set[str] = set()
        used_edge_ordered: list[str] = []

        def mark_edge(eid: str | None):
            if not eid or eid not in edge_by_id:
                return
            if eid not in used_edge_set:
                used_edge_set.add(eid)
                used_edge_ordered.append(eid)
            eobj = edge_by_id[eid]
            if rid not in eobj["usedByRouteIds"]:
                eobj["usedByRouteIds"].append(rid)

        if pf_entries:
            mark_edge(platform_by_id[pf_entries[0]["platformId"]].get("edgeId"))

        hop_sources = set()
        for i_from, i_to in hop_pairs:
            p_from = pf_entries[i_from]["platformId"]
            p_to = pf_entries[i_to]["platformId"]
            key = (p_from, p_to)

            # 1) Use precomputed path strictly from a depot assigned to this route
            pre = None
            for did in dep_ids:
                pre = depot_pair_paths.get(did, {}).get(key)
                if pre is not None:
                    break

            if pre is not None:
                steps, hlen = pre
                src = "depot_precomputed"
            else:
                est = _find_directed_path(
                    adj_by_node, edge_by_id, platform_by_id[p_from], platform_by_id[p_to], mode
                )
                if est is not None:
                    steps, hlen = est
                    src = "estimated"
                else:
                    steps, hlen = [], 0.0
                    src = "unresolved"

            hop_sources.add(src)
            for stp in steps:
                mark_edge(stp["edgeId"])
            mark_edge(platform_by_id[p_to].get("edgeId"))

            hops.append({
                "fromPlatformIndex": i_from,
                "toPlatformIndex": i_to,
                "fromPlatformId": p_from,
                "toPlatformId": p_to,
                "source": src,
                "length": hlen,
                "steps": steps,
            })

        if not hops:
            route_path_source = "unresolved"
        elif hop_sources == {"depot_precomputed"}:
            route_path_source = "depot_precomputed"
        elif hop_sources == {"estimated"}:
            route_path_source = "estimated"
        elif hop_sources == {"unresolved"}:
            route_path_source = "unresolved"
        else:
            route_path_source = "mixed"
        source_counts[route_path_source] += 1

        routes.append({
            "id": rid,
            "name": str(d.get("name", "")),
            "routeNumber": str(d.get("routeNumber", "")),
            "color": _fmt_color(d.get("color", 0)),
            "mode": mode,
            "routeType": str(d.get("routeType") or "NORMAL"),
            "hidden": bool(d.get("hidden", False)),
            "circularState": circular,
            "depotIds": dep_ids,
            "platforms": pf_entries,
            "pathSource": route_path_source,
            "hops": hops,
            "usedEdgeIds": used_edge_ordered,
        })

    nodes = sorted(nodes_map.values(), key=lambda n: (n["x"], n["y"], n["z"]))
    return {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": generated_at or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "dimension": dimension,
        "coordSystem": {
            "unit": "minecraft_block",
            "axes": ["x", "y", "z"],
            "note": "Exact integer block coordinates from MTR4 saved data; nodes are matched strictly by (x, y, z) equality (never by proximity).",
        },
        "stats": {
            "nodes": len(nodes),
            "edges": len(edges),
            "stations": len(stations),
            "platforms": len(platforms),
            "sidings": len(sidings),
            "depots": len(depots),
            "routes": len(routes),
            "routesPrecomputed": source_counts["depot_precomputed"],
            "routesMixed": source_counts["mixed"],
            "routesEstimated": source_counts["estimated"],
            "routesUnresolved": source_counts["unresolved"],
        },
        "nodes": nodes,
        "edges": edges,
        "stations": stations,
        "platforms": platforms,
        "sidings": sidings,
        "depots": depots,
        "routes": routes,
    }


def main():
    ap = argparse.ArgumentParser(description="Extract MTR 4 physical rail network graph to dist/data/network.json")
    ap.add_argument("--world", required=True)
    ap.add_argument("--output", required=True)
    args = ap.parse_args()

    t0 = time.monotonic()
    mtr_base = os.path.join(args.world, "mtr", "minecraft", "overworld")
    if not os.path.isdir(mtr_base):
        mtr_base = os.path.join(args.world, "mtr", "overworld")

    raw_stations = _load_msgpack_dir(os.path.join(mtr_base, "stations"))
    raw_platforms = _load_msgpack_dir(os.path.join(mtr_base, "platforms"))
    raw_rails = _load_msgpack_dir(os.path.join(mtr_base, "rails"))
    raw_sidings = _load_msgpack_dir(os.path.join(mtr_base, "sidings"))
    raw_depots = _load_msgpack_dir(os.path.join(mtr_base, "depots"))
    raw_routes = _load_msgpack_dir(os.path.join(mtr_base, "routes"))

    payload = build_network_from_records(
        raw_stations, raw_platforms, raw_rails, raw_sidings, raw_depots, raw_routes
    )

    out_dir = os.path.join(args.output, "data")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "network.json")
    with open(out_path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(out_path + ".tmp", out_path)

    size_kb = os.path.getsize(out_path) / 1024.0
    st = payload["stats"]
    dt = time.monotonic() - t0
    print(
        f"[extract_network] Done in {dt:.2f}s -> {out_path} ({size_kb:.1f} KiB) | "
        f"nodes={st['nodes']}, edges={st['edges']}, platforms={st['platforms']}, "
        f"sidings={st['sidings']}, depots={st['depots']}, routes={st['routes']} "
        f"(precomputed={st['routesPrecomputed']}, mixed={st['routesMixed']}, "
        f"estimated={st['routesEstimated']}, unresolved={st['routesUnresolved']})",
        flush=True,
    )


if __name__ == "__main__":
    main()
