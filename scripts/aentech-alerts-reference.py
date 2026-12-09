#!/usr/bin/env python3
"""What AenTech's visits-alerts.py alerted on, and what it would alert on, for a time window.

Read-only and offline: imports visits-alerts.py and aen_prospects.py from AEN_DIR (default
~/aen-visits) without changing them, replays their detection over the archive at every STEP
minutes, and prints JSON. Never sends, never writes a state or lock file, never reads
alerts.env (so AEN_STAFF_NETWORK_ORGS is unset here: the staff-site rule still applies).

Usage: python3 -B aentech-alerts-reference.py --from ISO --to ISO [--step 10]

Output: {"replay": [{key, kind, subject, at, first_seen, label}], "inbox": [{key, kind, at, ...}],
         "state": {"sent_keys": [...], "inbox_seen": [...], "updated": ISO}}
"""
import argparse
import datetime as dt
import importlib.util
import json
import os
import sys

sys.dont_write_bytecode = True  # never leave .pyc files in the reference directory

REF = os.path.expanduser(os.environ.get("AEN_DIR", "~/aen-visits"))
sys.path.insert(0, REF)
spec = importlib.util.spec_from_file_location("visits_alerts", os.path.join(REF, "visits-alerts.py"))
va = importlib.util.module_from_spec(spec)
spec.loader.exec_module(va)
aen_prospects = va.aen_prospects


def iso(t):
    return t.astimezone(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--from", dest="start", required=True)
    ap.add_argument("--to", dest="end", required=True)
    ap.add_argument("--step", type=float, default=10.0, help="minutes between replayed passes")
    args = ap.parse_args()
    start, end = va.parse_ts(args.start), va.parse_ts(args.end)
    hold = dt.timedelta(seconds=90)

    events, _ = va.read_events(os.path.join(REF, "visits.jsonl"), 0)
    book = aen_prospects.Book.load(os.path.join(REF, "outreach.json"), None)
    inbox_exists = os.path.exists(os.path.join(REF, "inbox.jsonl"))

    # History as the cron job builds it: every pass adds settled, non-scanner token sessions.
    history = {}
    seen = {}
    t = start
    while t <= end:
        window_start = t - dt.timedelta(hours=va.WINDOW_H)
        evs = [e for e in events if window_start <= e["_t"] <= t]
        staff_nets = aen_prospects.staff_networks(evs)
        evs = va.staff_filter(evs, staff_nets)
        sessions = va.build_sessions(evs)
        scanners = va.scanner_sessions(sessions)
        va.update_history(history, sessions, scanners, t, hold)
        moments, _ = va.detect(evs, sessions, scanners, history, book, t, hold, window_start)
        if inbox_exists:  # same filter as run(): the inbox alert pings forms and chats
            kept = []
            for m in moments:
                if m["kind"] in ("contact", "chat"):
                    if m["subject"].split(":", 1)[0] in ("net", "anon", "sess"):
                        continue
                kept.append(m)
            moments = kept
        for m in moments:
            if m["t"] <= t and m["key"] not in seen:
                seen[m["key"]] = {"key": m["key"], "kind": m["kind"], "subject": m["subject"], "at": iso(m["t"]),
                                  "first_seen": iso(t), "urgent": m["urgent"], "label": m["label"]}
        t += dt.timedelta(minutes=args.step)

    # Inbox: one alert per form; chat lines alert per conversation once a visitor (or form) line exists.
    inbox = []
    entries, _ = va.read_inbox(os.path.join(REF, "inbox.jsonl"), 0)
    convs = {}
    for _, e in entries:
        ts = va.parse_ts(e.get("ts"))
        if ts is None or not (start - dt.timedelta(hours=va.WINDOW_H) <= ts <= end):
            continue
        if e.get("kind") == "chat":
            convs.setdefault(str(e.get("cid") or e["id"]), []).append(e)
        else:
            inbox.append({"key": e["id"], "kind": "form", "at": iso(ts), "staff": aen_prospects.is_staff(e), "host": e.get("h"),
                          "failed": e.get("delivery") in va.FAILED_DELIVERY})
    for cid, lines in convs.items():
        pinged = any(x.get("from") in ("visitor", "form") for x in lines)
        for e in lines:
            inbox.append({"key": e["id"], "kind": "chat", "cid": cid, "at": iso(va.parse_ts(e.get("ts"))), "pinged": pinged,
                          "staff": aen_prospects.is_staff(e), "host": e.get("h")})

    state = {}
    try:
        with open(os.path.join(REF, "alerts-state.json")) as f:
            st = json.load(f)
        state = {"sent_keys": sorted(st.get("sent_keys", {})), "inbox_seen": sorted(st.get("inbox", {}).get("seen", {})),
                 "subjects": sorted(st.get("subjects", {})), "updated": st.get("updated")}
    except (OSError, ValueError):
        pass
    print(json.dumps({"replay": sorted(seen.values(), key=lambda x: x["at"]), "inbox": inbox, "state": state}))


if __name__ == "__main__":
    main()
