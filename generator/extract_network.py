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

# Exact opposite compass directions for MTR 4's 16-way tangent angles.
# Real MTR 4 saved data uses NEE/SWW/SEE/NWW; ENE/WSW/ESE/WNW are also mapped as aliases.
OPPOSITE_ANGLE = {
    "N": "S", "S": "N",
    "E": "W", "W": "E",
    "NE": "SW", "SW": "NE",
    "NW": "SE", "SE": "NW",
    "NNE": "SSW", "SSW": "NNE",
    "NNW": "SSE", "SSE": "NNW",
    "NEE": "SWW", "SWW": "NEE",
    "SEE": "NWW", "NWW": "SEE",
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


def _load_msgpack_dir_strict(dir_path: str) -> dict:
    """
    Read all MessagePack records under `dir_path`, recording read/decode failures explicitly
    so input corruption or missing directories are never silently mistaken for empty data.
    """
    result = {
        "dirPath": dir_path,
        "exists": os.path.isdir(dir_path),
        "files": 0,
        "records": [],
        "readErrors": [],
        "decodeErrors": [],
    }
    if not result["exists"]:
        return result
    for r, _, fs in os.walk(dir_path):
        for fn in sorted(fs):
            p = os.path.join(r, fn)
            result["files"] += 1
            try:
                with open(p, "rb") as f:
                    raw = f.read()
            except Exception as exc:
                result["readErrors"].append(f"{p}: {exc}")
                continue
            try:
                obj = eo.mp_decode(raw)
                if not isinstance(obj, dict):
                    result["decodeErrors"].append(f"{p}: expected msgpack map, got {type(obj).__name__}")
                else:
                    result["records"].append(obj)
            except Exception as exc:
                result["decodeErrors"].append(f"{p}: {exc}")
    return result


def _load_msgpack_dir(dir_path: str) -> list[dict]:
    return _load_msgpack_dir_strict(dir_path)["records"]


def _can_continue_angle(
    in_ang: str,
    out_ang: str,
    *,
    allow_turnback: bool = False,
    same_edge_reversal: bool = False,
    strict: bool = False,
) -> bool:
    """
    In MTR 4, a rail segment enters node N along tangent angle `in_ang` (its angle at N)
    and continues smoothly onto another outgoing rail at N whose angle at N is OPPOSITE_ANGLE[in_ang].
    When `allow_turnback` is True on a `canTurnBack` rail, MTR 4 permits reversing back onto the
    same edge (`same_edge_reversal=True`, `out_ang == in_ang`).
    In `strict` mode (precomputed path verification), missing/unknown angles are rejected rather
    than permissively accepted.
    """
    if not in_ang or not out_ang:
        return not strict
    opp = OPPOSITE_ANGLE.get(in_ang)
    if opp is None:
        return not strict
    if out_ang == opp and not same_edge_reversal:
        return True
    if allow_turnback and same_edge_reversal and out_ang == in_ang:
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
    - Enforces MTR 4 16-compass tangent continuity at every turnout/switch; reversal is permitted
      only back along a `canTurnBack` rail (matching MTR 4's real pathfinder behavior).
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
    # State: (node_id, arrive_angle_at_node, prev_edge_id_if_turnback_else_empty)
    dist_map: dict[tuple[str, str, str], float] = {}
    prev_map: dict[tuple[str, str, str], tuple[tuple[str, str, str] | None, str, str, float]] = {}
    pq: list[tuple[float, str, str, str]] = []

    # Train can depart start platform in whichever direction(s) the platform rail allows
    if se["allowUV"]:
        st = (se["v"], se["angV"], start_eid if se["flags"]["canTurnBack"] else "")
        dist_map[st] = 0.0
        prev_map[st] = (None, start_eid, "uv", 0.0)
        heapq.heappush(pq, (0.0, st[0], st[1], st[2]))
    if se["allowVU"]:
        st = (se["u"], se["angU"], start_eid if se["flags"]["canTurnBack"] else "")
        dist_map[st] = 0.0
        prev_map[st] = (None, start_eid, "vu", 0.0)
        heapq.heappush(pq, (0.0, st[0], st[1], st[2]))

    goal_state = None
    goal_step = None
    visited = set()

    while pq:
        cost, cur_node, in_ang, prev_tb_eid = heapq.heappop(pq)
        st = (cur_node, in_ang, prev_tb_eid)
        if st in visited:
            continue
        visited.add(st)

        # Look up the previous edge ID so we can detect same-edge reversal cleanly
        prev_rec = prev_map.get(st)
        prev_eid = prev_rec[1] if prev_rec else ""

        for out in adj_by_node.get(cur_node, ()):
            eid = out["edgeId"]
            if out["mode"] != mode:
                continue
            if not out["allowed"]:
                continue
            same_edge = (eid == prev_eid)
            can_tb = bool(prev_tb_eid) and (eid == prev_tb_eid)
            if not _can_continue_angle(
                in_ang,
                out["startAng"],
                allow_turnback=can_tb,
                same_edge_reversal=same_edge,
                strict=False,
            ):
                continue

            next_cost = cost + out["length"]
            if eid == end_eid:
                goal_state = st
                goal_step = (eid, out["dir"], out["length"])
                break

            nst = (out["toNode"], out["endAng"], eid if out["canTurnBack"] else "")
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
    expected_mode: str | None = None,
) -> dict | None:
    """
    Strictly validate and match a single MTR4 precomputed path segment against the current physical rail graph.
    Verifies:
      - Exact 3D start/end coordinates (p1 != p2)
      - Required segment attributes (`startAngle`, `endAngle`, `shape`) are present (no guesswork on missing metadata)
      - Directional traversability (`allowUV` / `allowVU` > 0)
      - Exact tangent angles (`angU`/`angV`), rail shape, verticalRadius (when present), and transport mode
      - Unambiguous match: rejects if 0 or >=2 physical edges match identical criteria.
    """
    if not isinstance(seg, dict):
        return None
    sp = seg.get("startPosition")
    ep = seg.get("endPosition")
    if not isinstance(sp, dict) or not isinstance(ep, dict):
        return None
    if not all(k in sp for k in ("x", "y", "z")) or not all(k in ep for k in ("x", "y", "z")):
        return None
    p1 = _pos_tuple(sp)
    p2 = _pos_tuple(ep)
    if p1 == p2:
        return None

    s_ang = str(seg.get("startAngle") or "").strip()
    e_ang = str(seg.get("endAngle") or "").strip()
    shape = str(seg.get("shape") or "").strip()
    if not s_ang or not e_ang or not shape:
        return None
    if s_ang not in OPPOSITE_ANGLE or e_ang not in OPPOSITE_ANGLE:
        return None

    has_vrad = "verticalRadius" in seg and seg.get("verticalRadius") is not None
    seg_vrad = float(seg.get("verticalRadius", 0.0)) if has_vrad else 0.0

    canon = (p1, p2) if p1 <= p2 else (p2, p1)
    cands = edges_by_pair.get(canon)
    if not cands:
        return None
    direction = "uv" if p1 <= p2 else "vu"

    matched = []
    for ed in cands:
        if expected_mode and ed["mode"] != expected_mode:
            continue
        allowed = ed["allowUV"] if direction == "uv" else ed["allowVU"]
        if not allowed:
            continue
        eu_ang = ed["angU"] if direction == "uv" else ed["angV"]
        ev_ang = ed["angV"] if direction == "uv" else ed["angU"]
        if eu_ang != s_ang or ev_ang != e_ang:
            continue
        if ed["shape"] != shape:
            continue
        if has_vrad and abs(seg_vrad - float(ed.get("verticalRadius", 0.0))) > 0.05:
            continue
        matched.append(ed)

    # Reject missing or ambiguous (multiple indistinguishable parallel rails) matches
    if len(matched) != 1:
        return None

    ed = matched[0]
    return {
        "edgeId": ed["id"],
        "dir": direction,
        "length": ed["length"],
        "p1": p1,
        "p2": p2,
        "uNode": node_id_for(p1),
        "vNode": node_id_for(p2),
        "startAng": s_ang,
        "endAng": e_ang,
        "edge": ed,
    }


def _validate_precomputed_chain(
    raw_segs: list[dict],
    edges_by_pair: dict[tuple[tuple[int, int, int], tuple[int, int, int]], list[dict]],
    edge_by_id: dict[str, dict],
    *,
    expected_mode: str | None = None,
    start_anchor: dict | None = None,
    end_anchor: dict | None = None,
) -> tuple[list[dict], float] | None:
    """
    Validate an entire MTR4 precomputed segment sequence (`depot.path` hop or siding pullOut/pullIn):
      1. Every segment matches a unique, currently traversable physical edge (coords, angles, shape, speed > 0).
      2. Consecutive segments share exact 3D endpoints (`prev.p2 == cur.p1`) with valid MTR4 tangent
         angle continuity or valid same-edge turnback (`flags.canTurnBack == True`).
      3. Optional `start_anchor` (platform/siding dict) aligns with the chain start node & departure angle.
      4. Optional `end_anchor` (platform/siding dict) aligns with the chain end edge/node.
    Returns `(steps, total_length)` if completely valid, or `None` if any check fails.
    """
    if not raw_segs:
        return None

    matched_segs = []
    for seg in raw_segs:
        m = _match_precomputed_segment_to_edge(seg, edges_by_pair, expected_mode=expected_mode)
        if m is None:
            return None
        matched_segs.append(m)

    # Verify start anchor alignment (platform or siding)
    if start_anchor is not None:
        first = matched_segs[0]
        sa_nodes = {start_anchor["u"], start_anchor["v"]}
        if first["uNode"] not in sa_nodes:
            return None
        sa_eid = start_anchor.get("edgeId")
        if sa_eid and sa_eid in edge_by_id and first["edgeId"] != sa_eid:
            sa_ed = edge_by_id[sa_eid]
            # Leaving start platform/siding out of `first["uNode"]` must smoothly continue its tangent angle
            sa_exit_ang = sa_ed["angU"] if first["uNode"] == sa_ed["u"] else sa_ed["angV"]
            if not _can_continue_angle(sa_exit_ang, first["startAng"], allow_turnback=False, same_edge_reversal=False, strict=True):
                return None

    # Verify end anchor alignment (platform or siding)
    if end_anchor is not None:
        last = matched_segs[-1]
        ea_eid = end_anchor.get("edgeId")
        if ea_eid:
            if last["edgeId"] != ea_eid:
                return None
        else:
            ea_nodes = {end_anchor["u"], end_anchor["v"]}
            if last["vNode"] not in ea_nodes:
                return None

    # Verify consecutive node & tangent angle continuity across the whole chain
    for i in range(1, len(matched_segs)):
        prev = matched_segs[i - 1]
        cur = matched_segs[i]
        if prev["p2"] != cur["p1"]:
            return None
        same_edge = (prev["edgeId"] == cur["edgeId"])
        if same_edge:
            # Reversal along the same rail is valid only if reversing direction on a canTurnBack rail
            if prev["dir"] == cur["dir"]:
                return None
            if not prev["edge"]["flags"]["canTurnBack"]:
                return None
            if not _can_continue_angle(
                prev["endAng"],
                cur["startAng"],
                allow_turnback=True,
                same_edge_reversal=True,
                strict=True,
            ):
                return None
        else:
            if not _can_continue_angle(
                prev["endAng"],
                cur["startAng"],
                allow_turnback=False,
                same_edge_reversal=False,
                strict=True,
            ):
                return None

    steps = [{"edgeId": m["edgeId"], "dir": m["dir"]} for m in matched_segs]
    total_len = round(sum(m["length"] for m in matched_segs), 2)
    return (steps, total_len)


def _extract_siding_path(
    raw_segs: list[dict],
    edges_by_pair: dict[tuple[tuple[int, int, int], tuple[int, int, int]], list[dict]],
    edge_by_id: dict[str, dict],
    *,
    siding_anchor: dict,
    is_pull_out: bool,
    mode: str,
) -> dict:
    if not raw_segs:
        return {"source": "none", "length": 0.0, "steps": []}
    validated = _validate_precomputed_chain(
        raw_segs,
        edges_by_pair,
        edge_by_id,
        expected_mode=mode,
        start_anchor=siding_anchor if is_pull_out else None,
        end_anchor=None if is_pull_out else siding_anchor,
    )
    if validated is None:
        return {"source": "unresolved", "length": 0.0, "steps": []}
    steps, total_len = validated
    return {"source": "siding_precomputed", "length": total_len, "steps": steps}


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
        flagged = [ed for ed in cands if ed["flags"].get(prefer_flag)]
        if len(flagged) == 1:
            return flagged[0]["id"]
        if len(flagged) > 1:
            return None
        return cands[0]["id"] if len(cands) == 1 else None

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

        sd_mode = _normalize_mode(d.get("transportMode"))
        siding_anchor = {"u": u_id, "v": v_id, "edgeId": eid}
        pull_out = _extract_siding_path(
            d.get("pathSidingToMainRoute") or [],
            edges_by_pair,
            edge_by_id,
            siding_anchor=siding_anchor,
            is_pull_out=True,
            mode=sd_mode,
        )
        pull_in = _extract_siding_path(
            d.get("pathMainRouteToSiding") or [],
            edges_by_pair,
            edge_by_id,
            siding_anchor=siding_anchor,
            is_pull_out=False,
            mode=sd_mode,
        )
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
            "mode": sd_mode,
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

    # 6. Pre-index MTR4 depot precomputed paths -> per-depot (from_pf, to_pf) -> (steps, length)
    #    Every hop is strictly validated (coords, angles, shape, speed > 0, continuity, turnback, start/end platform alignment).
    raw_route_pids: dict[str, list[str]] = {}
    for d in raw_routes:
        rid = hex_id(d.get("id", 0))
        # Preserve raw platform order including any missing IDs so depot path starting platform does not shift!
        pids = [hex_id(pd.get("platformId", 0)) for pd in (d.get("routePlatformData") or [])]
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
        prev_pf: str | None = first_pids[0] if first_pids[0] in platform_by_id else None
        cur_raw_segs: list[dict] = []
        pair_map: dict[tuple[str, str], tuple[list[dict], float]] = {}

        for seg in dpath:
            cur_raw_segs.append(seg)
            pf_raw = seg.get("savedRailBaseId", 0)
            pf_hex = hex_id(pf_raw) if pf_raw else None

            if pf_hex:
                if prev_pf and prev_pf in platform_by_id and pf_hex in platform_by_id:
                    # Only record when starting from a distinct platform (or circular self-loop with >1 edge)
                    if prev_pf != pf_hex or len(cur_raw_segs) > 1:
                        validated = _validate_precomputed_chain(
                            cur_raw_segs,
                            edges_by_pair,
                            edge_by_id,
                            expected_mode=dep["mode"],
                            start_anchor=platform_by_id[prev_pf],
                            end_anchor=platform_by_id[pf_hex],
                        )
                        if validated is not None:
                            key = (prev_pf, pf_hex)
                            if key not in pair_map:
                                pair_map[key] = validated
                prev_pf = pf_hex if pf_hex in platform_by_id else None
                cur_raw_segs = []

        depot_pair_paths[did] = pair_map

    # 7. Routes (all routes including hidden/deadhead; preserves original platform order including missing platforms)
    routes: list[dict] = []
    source_counts = {"depot_precomputed": 0, "mixed": 0, "estimated": 0, "unresolved": 0}
    missing_platform_refs = 0

    for d in sorted(raw_routes, key=lambda x: (str(x.get("name", "")), hex_id(x.get("id", 0)))):
        rid = hex_id(d.get("id", 0))
        mode = _normalize_mode(d.get("transportMode"))
        circular = str(d.get("circularState") or "NONE").upper()
        dep_ids = route_to_depots.get(rid, [])
        pf_entries = []
        for idx_p, pd in enumerate(d.get("routePlatformData") or []):
            pid = hex_id(pd.get("platformId", 0))
            pf = platform_by_id.get(pid)
            if pf is None:
                missing_platform_refs += 1
                pf_entries.append({
                    "index": idx_p,
                    "platformId": pid,
                    "stationId": None,
                    "customDestination": str(pd.get("customDestination") or ""),
                    "missing": True,
                })
                continue
            pf_entries.append({
                "index": idx_p,
                "platformId": pid,
                "stationId": pf["stationId"],
                "customDestination": str(pd.get("customDestination") or ""),
                "missing": False,
            })
            if rid not in pf["routeIds"]:
                pf["routeIds"].append(rid)

        # Build consecutive hop pairs (preserving exact original order; never bridge across missing platforms)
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

        if pf_entries and not pf_entries[0]["missing"]:
            mark_edge(platform_by_id[pf_entries[0]["platformId"]].get("edgeId"))

        hop_sources = set()
        for i_from, i_to in hop_pairs:
            ent_from = pf_entries[i_from]
            ent_to = pf_entries[i_to]
            p_from = ent_from["platformId"]
            p_to = ent_to["platformId"]

            if ent_from["missing"] or ent_to["missing"]:
                # Never fabricate or skip across a missing platform reference
                hop_sources.add("unresolved")
                if not ent_to["missing"]:
                    mark_edge(platform_by_id[p_to].get("edgeId"))
                hops.append({
                    "fromPlatformIndex": i_from,
                    "toPlatformIndex": i_to,
                    "fromPlatformId": p_from,
                    "toPlatformId": p_to,
                    "source": "unresolved",
                    "unresolvedReason": "missing_platform",
                    "length": 0.0,
                    "steps": [],
                })
                continue

            key = (p_from, p_to)

            # 1) Use strictly validated precomputed path from a depot assigned to this route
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

            hop_obj = {
                "fromPlatformIndex": i_from,
                "toPlatformIndex": i_to,
                "fromPlatformId": p_from,
                "toPlatformId": p_to,
                "source": src,
                "length": hlen,
                "steps": steps,
            }
            if src == "unresolved":
                hop_obj["unresolvedReason"] = "no_valid_path"
            hops.append(hop_obj)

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
            "missingPlatformRefs": missing_platform_refs,
        },
        "nodes": nodes,
        "edges": edges,
        "stations": stations,
        "platforms": platforms,
        "sidings": sidings,
        "depots": depots,
        "routes": routes,
    }


def load_world_mtr_records(world_dir: str, *, allow_empty_world: bool = False, ignore_corrupt: bool = False) -> dict:
    """
    Load all 6 MTR 4 record directories from `world_dir` with strict failure detection so
    missing input directories or corrupt files never overwrite an existing healthy network.json.
    """
    if not os.path.isdir(world_dir):
        raise RuntimeError(f"World directory does not exist: {world_dir}")

    mtr_base = os.path.join(world_dir, "mtr", "minecraft", "overworld")
    if not os.path.isdir(mtr_base):
        alt = os.path.join(world_dir, "mtr", "overworld")
        if os.path.isdir(alt):
            mtr_base = alt
        else:
            raise RuntimeError(
                f"MTR4 data directory not found under world ({mtr_base} or {alt}). "
                "Verify --world points to a valid Minecraft world directory."
            )

    categories = ("stations", "platforms", "rails", "sidings", "depots", "routes")
    loaded = {cat: _load_msgpack_dir_strict(os.path.join(mtr_base, cat)) for cat in categories}

    existing_dirs = [cat for cat in categories if loaded[cat]["exists"]]
    if not existing_dirs and not allow_empty_world:
        raise RuntimeError(
            f"No MTR4 entity subdirectories ({', '.join(categories)}) exist under {mtr_base}. "
            "Pass --allow-empty-world if an intentionally empty MTR world is expected."
        )

    read_errors = [err for cat in categories for err in loaded[cat]["readErrors"]]
    decode_errors = [err for cat in categories for err in loaded[cat]["decodeErrors"]]
    total_files = sum(loaded[cat]["files"] for cat in categories)

    if (read_errors or decode_errors) and not ignore_corrupt:
        sample = (read_errors + decode_errors)[:5]
        raise RuntimeError(
            f"Aborted network extraction due to input errors "
            f"(readErrors={len(read_errors)}, decodeErrors={len(decode_errors)}, totalFiles={total_files}). "
            f"Sample: {'; '.join(sample)}"
        )

    return {
        "mtrBase": mtr_base,
        "totalFiles": total_files,
        "readErrorCount": len(read_errors),
        "decodeErrorCount": len(decode_errors),
        "missingDirs": [cat for cat in categories if not loaded[cat]["exists"]],
        "records": {cat: loaded[cat]["records"] for cat in categories},
    }


def main():
    ap = argparse.ArgumentParser(description="Extract MTR 4 physical rail network graph to dist/data/network.json")
    ap.add_argument("--world", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--allow-empty-world", action="store_true", help="Allow extracting a world with no MTR subdirectories")
    ap.add_argument("--ignore-corrupt", action="store_true", help="Skip unreadable/corrupt msgpack files instead of aborting")
    args = ap.parse_args()

    t0 = time.monotonic()
    try:
        bundle = load_world_mtr_records(
            args.world,
            allow_empty_world=args.allow_empty_world,
            ignore_corrupt=args.ignore_corrupt,
        )
    except Exception as exc:
        print(f"[extract_network] ERROR: {exc}", file=sys.stderr, flush=True)
        sys.exit(2)

    recs = bundle["records"]
    out_dir = os.path.join(args.output, "data")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "network.json")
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
    payload = build_network_from_records(
        recs["stations"],
        recs["platforms"],
        recs["rails"],
        recs["sidings"],
        recs["depots"],
        recs["routes"],
        generated_at=prev_generated or now_str,
    )
    serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    network_changed = serialized != (prev_text or "")
    if network_changed and prev_generated:
        payload["generatedAt"] = now_str
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    tmp_path = out_path + ".tmp"
    try:
        if network_changed:
            with open(tmp_path, "w", encoding="utf-8") as f:
                f.write(serialized)
            os.replace(tmp_path, out_path)
    except Exception as exc:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        print(f"[extract_network] ERROR writing {out_path}: {exc}", file=sys.stderr, flush=True)
        sys.exit(1)

    size_kb = os.path.getsize(out_path) / 1024.0
    st = payload["stats"]
    dt = time.monotonic() - t0
    warn_str = ""
    if bundle["readErrorCount"] or bundle["decodeErrorCount"] or bundle["missingDirs"]:
        warn_str = (
            f" | readErrors={bundle['readErrorCount']}, decodeErrors={bundle['decodeErrorCount']}, "
            f"missingDirs={bundle['missingDirs']}"
        )
    print(
        f"[extract_network] Done in {dt:.2f}s -> {out_path} ({size_kb:.1f} KiB) | "
        f"nodes={st['nodes']}, edges={st['edges']}, platforms={st['platforms']}, "
        f"sidings={st['sidings']}, depots={st['depots']}, routes={st['routes']} "
        f"(precomputed={st['routesPrecomputed']}, mixed={st['routesMixed']}, "
        f"estimated={st['routesEstimated']}, unresolved={st['routesUnresolved']}, "
        f"missingPfRefs={st['missingPlatformRefs']}){warn_str}",
        flush=True,
    )


if __name__ == "__main__":
    main()
