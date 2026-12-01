"""Compare random chaos runs before and after a change, seed by seed.

    python3 compare.py BEFORE AFTER        each one a folder (runs/ on the bastion, or your downloads) or a run file
    python3 compare.py runs/               one folder, split by the variant name: the first label against each other one

Runs with the same seed got the same faults at the same times, so each seed is a fair before/after pair.
Run the baseline twice on the same seeds first: the difference between those two is your noise.
The luck column says how often a change that does nothing would look at least this good. Use 5 or more seeds.
"""

import glob
import json
import os
import sys
from math import comb

ROWS = [
    ("oos", "out of service (s)", True),
    ("oos_no_majority", "  no majority possible", True),
    ("oos_removed_leader", "  working leader removed", True),
    ("oos_cant_hear", "  leader can't hear", True),
    ("oos_noticing", "  failure detection", True),
    ("oos_election_delay", "  election delay", True),
    ("oos_electing", "  first election", True),
    ("oos_retrying", "  extra election rounds", True),
    ("oos_catching_up", "  catching up", True),
    ("oos_slow_commits", "  slow commits", True),
    ("oos_first_write", "  new leader's first write", True),
    ("oos_reconnecting", "  reconnecting", True),
    ("oos_unknown", "  unknown", True),
    ("writes_per_sec", "writes per second", False),
    ("ack_rate", "ACK rate", False),
    ("p50", "p50 latency (ms)", True),
    ("p99", "p99 latency (ms)", True),
    ("elections", "elections started", True, True),
    ("elections_removed_leader", "  removed a working leader", True, True),
    ("elections_hopeless", "  hopeless", True, True),
    ("detect_ms", "failure detection (ms)", True),
    ("delay_ms", "election delay (ms)", True),
    ("election_ms", "election latency (ms)", True),
    ("back_ms", "back after a lost leader (ms)", True),
]


def load(paths):
    runs = []
    for path in paths:
        files = sorted(glob.glob(os.path.join(path, "*.json")) + glob.glob(os.path.join(path, "*", "summary.json"))) if os.path.isdir(path) else [path]
        for file in files:
            if os.path.basename(file) in ("frames.json", "raw.json"): continue
            try:
                with open(file) as f: saved = json.load(f)
            except (OSError, ValueError):
                continue
            if isinstance(saved, dict) and saved.get("run") and saved.get("summary"): runs.append(saved)
    return runs


def by_label(runs):
    groups = {}
    for saved in runs: groups.setdefault(saved["run"].get("label") or "baseline", []).append(saved)
    return groups


def pair(before, after):
    first = {saved["run"]["seed"]: saved for saved in before}
    second = {saved["run"]["seed"]: saved for saved in after}
    pairs = [(seed, first[seed], second[seed]) for seed in sorted(set(first) & set(second))]
    return pairs, sorted(set(first) - set(second)), sorted(set(second) - set(first))


def value(saved, key):
    found = saved["summary"].get("metrics", {}).get(key)
    return float(found) if isinstance(found, (int, float)) else None


def median(values):
    values = sorted(values)
    if not values: return None
    middle = len(values) // 2
    return values[middle] if len(values) % 2 else (values[middle - 1] + values[middle]) / 2


def change(pairs, key, lower_is_better):
    deltas = []
    better = worse = 0
    for seed, before, after in pairs:
        a, b = value(before, key), value(after, key)
        if a is None or b is None: continue
        deltas.append(b - a)
        if a == b: continue
        if (b < a) if lower_is_better else (b > a): better += 1
        else: worse += 1
    return {"median": median(deltas), "better": better, "worse": worse, "of": len(deltas)}


def luck(better, worse):
    """how often a change that does nothing would still look at least this good, if each seed were a coin flip"""
    flips = better + worse
    if flips == 0: return None
    return sum(comb(flips, heads) for heads in range(better, flips + 1)) / 2 ** flips


def fmt(number, count=False):
    if number is None: return "–"
    if count: return f"{number:,.0f}" if number == int(number) else f"{number:,.1f}"
    return f"{number:,.0f}" if abs(number) >= 100 else f"{number:,.2f}"


def report(name_before, name_after, before, after):
    pairs, only_before, only_after = pair(before, after)
    print(f"\n{name_before}  →  {name_after}   ({len(pairs)} seeds in both)")
    if not pairs:
        print("  no seed appears in both. run them with the same seeds (the run page's seed box)")
        return
    failed = [seed for seed, b, a in pairs if not (b["summary"].get("passed") and a["summary"].get("passed"))]
    if failed: print(f"  a check failed on seeds {failed}. those runs may not be fair data")

    seeds = [seed for seed, b, a in pairs]
    print(f"  {'':34}" + "".join(f"{str(seed)[-10:]:>16}" for seed in seeds) + f"{'median change':>16}{'better on':>12}{'luck':>7}")
    for key, label, lower_is_better, *count in ROWS:
        count = bool(count and count[0])
        cells = []
        for seed, b, a in pairs:
            x, y = value(b, key), value(a, key)
            cells.append("–" if x is None or y is None else f"{fmt(x, count)}→{fmt(y, count)}")
        if all(cell == "–" for cell in cells): continue
        row = change(pairs, key, lower_is_better)
        delta = row["median"]
        sign = "" if delta is None else ("+" if delta > 0 else "")
        chance = luck(row["better"], row["worse"])
        print(f"  {label:<34}" + "".join(f"{cell:>16}" for cell in cells)
              + f"{(sign + fmt(delta, count)) if delta is not None else '–':>16}{row['better']:>7} of {row['of']}"
              + f"{'–' if chance is None else f'{chance:.0%}':>7}")
    if only_before: print(f"  only in {name_before}: seeds {only_before}")
    if only_after: print(f"  only in {name_after}: seeds {only_after}")
    print(f"  luck: how often a change that does nothing would look at least this good (each seed a coin flip). "
          f"under 5% is worth believing; with {len(pairs)} seeds it can't go below {luck(len(pairs), 0):.0%}")


def main(args):
    if len(args) == 1:
        groups = by_label(load(args))
        if len(groups) < 2:
            print(f"found {sum(len(g) for g in groups.values())} runs with labels {sorted(groups)}. need two labels to compare")
            return
        names = sorted(groups, key=lambda name: (name != "baseline", name))
        for other in names[1:]: report(names[0], other, groups[names[0]], groups[other])
    elif len(args) == 2:
        report(args[0], args[1], load([args[0]]), load([args[1]]))
    else:
        print(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
