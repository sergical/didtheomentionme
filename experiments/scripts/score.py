# Scores each detection method against the hand-labelled intervals in gt.json.
import json, math, sys
from pathlib import Path

d = Path(sys.argv[1])
def sec(m): a, b = m.split(":"); return int(a) * 60 + int(b)
gt = [(sec(g["start"]), sec(g["end"]) + 3) for g in json.loads((d / "gt.json").read_text())]  # +3: labels sampled every 4 s
pos = {s for a, b in gt for s in range(a, b + 1)}
load = lambda f: [json.loads(l) for l in (d / f).read_text().splitlines()]
flash = {n: {r["t"]: r["p"] for r in load(f"flash{n}.jsonl")} for n in (1280, 640)}
omni = {r["clip"]: r["p"] for r in load("omni.jsonl")}
scenes = [(float(t), float(s)) for t, s in (l.split() for l in (d / "scenes.tsv").read_text().splitlines())]
dur = max(flash[1280]) + 1
PRICE = {"flash": 0.038, "omni": 0.15}

def report(name, checked, p, th):
    hits = {t for t in checked if p.get(t, 0) >= th}
    found = sum(any(a <= t <= b for t in hits) for a, b in gt)
    fp = len(hits - pos)
    print(f"{name:<44} frames={len(checked):>5}  intervals {found}/{len(gt)}  false+ frames={fp}")

for th in (0.5, 0.8):
    print(f"--- clef-flash threshold {th}")
    for n in (1280, 640):
        report(f"brute force 1 fps @{n}px", set(range(dur)), flash[n], th)
    for sth in (0.1, 0.2, 0.3):
        cuts = {min(math.ceil(t), dur - 1) for t, s in scenes if s >= sth} | {0}
        report(f"scene>={sth} @640px", cuts, flash[640], th)
        # Also keep one frame every 10 s so a post that slides in without a hard cut is still sampled.
        report(f"scene>={sth} + every 10 s @640px", cuts | set(range(0, dur, 10)), flash[640], th)
    for oth in (0.3, 0.5):
        clips = {c for c, p in omni.items() if p is not None and p >= oth}
        inside = {t for t in range(dur) if t // 60 in clips}
        report(f"omni>={oth} ({len(clips)}/{len(omni)} clips) then 1 fps @640", inside, flash[640], th)

# Which intervals does brute force miss, and what does the model say there?
print("--- per-interval max p (640px brute force) and omni clip p")
for a, b in gt:
    mp = max(flash[640].get(t, 0) for t in range(a, b + 1))
    print(f"{a//60}:{a%60:02d}-{b//60}:{b%60:02d}  max_p={mp:.2f}  omni={omni.get(a//60)}")
print("--- cost for this 41 min video")
print(f"flash 1280 brute: ${sum(r['tokens'] for r in load('flash1280.jsonl'))*PRICE['flash']/1e6:.3f}")
print(f"flash 640 brute:  ${sum(r['tokens'] for r in load('flash640.jsonl'))*PRICE['flash']/1e6:.3f}")
print(f"omni all clips:   ${sum(r['tokens'] for r in load('omni.jsonl'))*PRICE['omni']/1e6:.3f}")

# Clef 2 against clef-flash on the same 640 px frames, 1 fps brute force, when those runs exist.
runs = {"clef-flash": ("flash640.jsonl", 0.038), "clef-2": ("clef2-640.jsonl", 0.24), "clef-2, 12 frames a call": ("clef2x12-640.jsonl", 0.24)}
runs = {k: v for k, v in runs.items() if (d / v[0]).exists()}
if len(runs) > 1:
    print("--- clef-2 vs clef-flash, 1 fps @640px (frames with a label: %d, without: %d)" % (len(pos & set(range(dur))), dur - len(pos & set(range(dur)))))
    for name, (f, price) in runs.items():
        rows = load(f)
        failed = [r["t"] for r in rows if r.get("error") or r.get("p") is None]
        if failed or len({r["t"] for r in rows}) != dur:
            sys.exit(f"{f}: {len(failed)} failed seconds and {len({r['t'] for r in rows})}/{dur} seconds answered; rerun them first")
        p = {r["t"]: r["p"] for r in rows}
        calls = sum(1 for r in rows if r.get("tokens"))
        print(f"{name}: {calls} calls, {sum(r.get('tokens') or 0 for r in rows)} input tokens, ${sum(r.get('tokens') or 0 for r in rows) * price / 1e6:.3f}")
        for th in (0.3, 0.5, 0.75, 0.9):
            report(f"  threshold {th}", set(range(dur)), p, th)
        # Seconds the labels mark as a post on screen, and seconds outside every label, by the model's probability.
        inside = sorted(p[t] for t in pos if t in p)
        outside = sorted(p[t] for t in range(dur) if t not in pos)
        sure_in = sum(v >= 0.9 for v in inside) / len(inside)
        sure_out = sum(v <= 0.1 for v in outside) / len(outside)
        unsure = sum(0.1 < v < 0.9 for v in inside + outside)
        print(f"  labeled seconds with p>=0.9: {sure_in:.0%}   unlabeled seconds with p<=0.1: {sure_out:.0%}   seconds between 0.1 and 0.9: {unsure}")
    print("  per-interval max p: " + "  ".join(f"{a//60}:{a%60:02d} " + "/".join(f"{max(({r['t']: r.get('p') or 0 for r in load(f)}).get(t, 0) for t in range(a, b + 1)):.2f}" for f, _ in runs.values()) for a, b in gt))

# Read-aloud: does each model put every read post above every unread one?
ra = d / "readaloud-clef2.jsonl"
if ra.exists():
    rows = load("readaloud-clef2.jsonl")
    old = {(r["id"], r["handle"], r["prefix"]): r for r in load("readaloud.jsonl")}
    print(f"--- read aloud, {sum(r['read'] for r in rows)} read and {sum(not r['read'] for r in rows)} not read")
    failed = [r["handle"] for r in rows for m in ("flash", "clef", "clef2", "clef2Criteria") if r[m].get("error") or r[m].get("p") is None]
    if failed:
        sys.exit(f"readaloud-clef2.jsonl: failed answers for {failed}; rerun first")
    for m in ("flash", "clef", "clef2", "clef2Criteria"):
        yes = sorted(r[m]["p"] for r in rows if r["read"])
        no = sorted(r[m]["p"] for r in rows if not r["read"])
        best = max((sum(v >= th for v in yes) + sum(v < th for v in no), th) for th in sorted(set(yes + no)))
        print(f"{m:<13} lowest read p={yes[0]:.4f}  highest not-read p={no[-1]:.4f}  gap={yes[0] - no[-1]:+.4f}  best cut p>={best[1]:.4f}: {best[0]}/{len(rows)} right")
    drift = [abs(r["clef"]["p"] - old[(r["id"], r["handle"], r["prefix"])]["clef"]["p"]) for r in rows]
    print(f"clef today vs October: largest change in p {max(drift):.3f}")
    for r in sorted(rows, key=lambda r: (not r["read"], -r["clef2"]["p"])):
        print(f"  {'read' if r['read'] else 'not '} {r['handle']:<16} {r['prefix'][:28]:<28} flash={r['flash']['p']:.2f} clef={r['clef']['p']:.2f} clef2={r['clef2']['p']:.2f} clef2+criteria={r['clef2Criteria']['p']:.2f}")
