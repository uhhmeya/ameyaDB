import bisect
import itertools
import math
import time
from array import array

NUM_NODES = 5
MAJORITY = NUM_NODES // 2 + 1
ALL_LINKS = [frozenset(pair) for pair in itertools.combinations(range(NUM_NODES), 2)]

FOLLOWER, CANDIDATE, LEADER, PRECANDIDATE = 0, 1, 2, 3
ROLE_NAMES = ["follower", "candidate", "leader", "precandidate"]

OUTAGE_MIN_SEC = 0.1
# what the client heard back: WRITE_WENT_THROUGH, LEADER_IS, IDK_WHO_LEADER_IS, no answer in time,
# WRITE_DID_NOT_GO_THROUGH, IDK_IF_WRITE_WENT_THROUGH
OUTCOMES = {"ok": 0, "redirect": 1, "no_leader": 2, "timeout": 3, "failed": 4, "unknown": 5}
# what the node's own record says happened to the write (Write_End in the engine). -1: no record
W_COMMITTED, W_NOT_LEADER, W_NO_LEADER, W_STEPPED_DOWN, W_COMMIT_TIMEOUT, W_LOST_BEFORE, W_OVERWRITTEN = range(7)
# what the node that took a write later saw committed at its index, for writes it answered IDK about
NO_FATE, FATE_OVERWRITTEN, FATE_SAME_LEADER, FATE_LATER_LEADER, FATE_HIDDEN = -1, 0, 1, 2, 3

t0 = 0.0
up = {n: False for n in range(NUM_NODES)}
stats = {}
role_of = {}
wins = []
votes = []
terms = []
marks = []
elections = []
prevotes = []
crowned = []
events = []
new_events = []
counts = {"snap_sent": 0, "snap_installed": 0, "notes_lost": 0}

acks = array("d")
ack_nodes = array("b")
acked = {}
maybe = {}
refused = {}
tick = dict({name: 0 for name in OUTCOMES}, served=0, lat=[])
totals = {name: 0 for name in OUTCOMES}

RAW_LISTS = ("changes", "votes_in", "votes_back", "noops", "ready", "stats", "wires", "applied", "snaps", "stalls", "fates")
raw = {name: [] for name in RAW_LISTS}
change_nodes = set()


class WriteLog:
    """every client and scout write, one row each, joined with what the node that got it says happened (by key + seq)"""

    def __init__(self):
        self.kind, self.outcome, self.node = array("b"), array("b"), array("b")
        self.began, self.ended = array("d"), array("d")
        self.server_end, self.sent_now = array("b"), array("b")
        self.server_t = array("d")
        self.lock_ms, self.disk_ms, self.commit_ms, self.reply_ms = array("f"), array("f"), array("f"), array("f")
        self.fate = array("b")
        # for the writes a later term committed: (log index, the write's term, the node's term when it found out)
        self.fate_entry = {}
        self.waiting = {}
        self.early = {}
        self.unsure = {}
        self.early_fates = {}

    def __len__(self):
        return len(self.began)

    def add_client(self, kind, key, seq, outcome, began, ended, node):
        i = len(self.began)
        self.kind.append(kind)
        self.outcome.append(OUTCOMES[outcome])
        self.node.append(node)
        self.began.append(began)
        self.ended.append(ended)
        self.server_end.append(-1)
        self.sent_now.append(0)
        self.server_t.append(0.0)
        for column in (self.lock_ms, self.disk_ms, self.commit_ms, self.reply_ms): column.append(0.0)
        self.fate.append(NO_FATE)
        server = self.early.pop((key, seq), None)
        if server: self.fill(i, key, seq, server)
        else: self.waiting[(key, seq)] = i

    def add_server(self, key, seq, server):
        i = self.waiting.pop((key, seq), None)
        if i is None: self.early[(key, seq)] = server
        else: self.fill(i, key, seq, server)

    def fill(self, i, key, seq, server):
        end, t, lock_ms, disk_ms, commit_ms, reply_ms, sent_now = server
        self.server_end[i], self.server_t[i], self.sent_now[i] = end, t, sent_now
        self.lock_ms[i], self.disk_ms[i], self.commit_ms[i], self.reply_ms[i] = lock_ms, disk_ms, commit_ms, reply_ms
        early = self.early_fates.pop((key, seq), None)
        if early is not None: self.set_fate(i, *early)
        elif end in (W_STEPPED_DOWN, W_COMMIT_TIMEOUT): self.unsure[(key, seq)] = i

    def add_fate(self, key, seq, fate, entry=None):
        """what the node that took a write later saw committed at its index. a fate note can beat the write's own record.
        entry: (log index, the write's term, the node's term when it found out)"""
        i = self.unsure.pop((key, seq), None)
        if i is None: self.early_fates[(key, seq)] = (fate, entry)
        else: self.set_fate(i, fate, entry)

    def set_fate(self, i, fate, entry):
        self.fate[i] = fate
        if entry is not None and fate == FATE_LATER_LEADER: self.fate_entry[i] = entry


write_log = WriteLog()


def begin_run():
    global t0, write_log
    t0 = time.time()
    for record in (stats, role_of, acked, maybe, refused):
        record.clear()
    for record in (wins, votes, terms, marks, elections, prevotes, crowned, events, new_events, acks):
        del record[:]
    del ack_nodes[:]
    for name in RAW_LISTS: raw[name] = []
    change_nodes.clear()
    write_log = WriteLog()
    for name in counts: counts[name] = 0
    for name in totals: totals[name] = 0
    next_tick()

def now():
    return time.time() - t0

def next_tick():
    old = dict(tick)
    tick.update(dict({name: 0 for name in OUTCOMES}, served=0, lat=[]))
    return old

def take_new_events():
    news = list(new_events)
    del new_events[:]
    return news

def add_event(t, node, kind, term=0):
    event = [round(t, 3), node, kind, term]
    events.append(event)
    new_events.append(event)

def set_role(t, node, role, term):
    if role_of.get(node) == (role, term): return
    role_of[node] = (role, term)
    add_event(t, node, ROLE_NAMES[role], term)

def on_node_msg(m):
    node, kind, words = m["node"], m["type"], m["msg"].split()
    t = m["wall_us"] / 1e6 - t0

    if kind == "stat":
        (term, role, leader, commit, applied, log_idx, snap_idx, apply_hash,
         conn, vreq, ae, snap, dropped, lost) = [int(word) for word in words[:14]]
        extra = [int(word) for word in words[14:24]] if len(words) >= 24 else [None] * 10
        stats[node] = {"t": t, "at": time.time(), "term": term, "role": role, "leader": leader,
                       "commit": commit, "applied": applied, "log_idx": log_idx, "snap_idx": snap_idx,
                       "hash": apply_hash, "conn": conn, "vreq": vreq, "ae": ae, "snap": snap, "dropped": dropped}
        raw["stats"].append([round(t, 4), node, term, role, leader, commit, log_idx, conn] + extra)
        up[node] = True
        terms.append((node, term))
        if role == LEADER and (term, node) not in wins: wins.append((term, node))
        counts["notes_lost"] = max(counts["notes_lost"], lost)
        if node not in change_nodes: set_role(t, node, role, term)

    elif kind == "change":
        old_term, new_term, old_role, new_role, leader = [int(word) for word in words[:5]]
        raw["changes"].append([round(t, 4), node, old_term, new_term, old_role, new_role, leader, words[5], int(words[6])])
        change_nodes.add(node)
        terms.append((node, new_term))
        if new_role == LEADER and (new_term, node) not in wins: wins.append((new_term, node))
        set_role(t, node, new_role, new_term)

    elif kind == "vote_in":
        candidate, cand_term, term_after, granted = [int(word) for word in words[:4]]
        raw["votes_in"].append([round(t, 4), node, candidate, cand_term, term_after, granted, words[4]] + [int(word) for word in words[5:10]])

    elif kind == "vote_back":
        sender, term, granted, my_term, my_role = [int(word) for word in words[:5]]
        raw["votes_back"].append([round(t, 4), node, sender, term, granted, my_term, my_role])

    elif kind in ("noop", "ready"):
        raw["noops" if kind == "noop" else "ready"].append([round(t, 4), node, int(words[0]), int(words[1])])

    elif kind == "wire":
        raw["wires"].append([round(t, 4), node, int(words[0]), int(words[1])])

    elif kind == "writes":
        for record in m["msg"].split("|"):
            parts = record.split()
            if len(parts) < 10: continue
            key, seq = parts[0], int(parts[1])
            end, t_us, lock_us, disk_us, commit_us, reply_us, sent_now = [int(word) for word in parts[2:9]]
            write_log.add_server(key, seq, (end, t_us / 1e6 - t0, lock_us / 1000, disk_us / 1000, commit_us / 1000, reply_us / 1000, sent_now))

    elif kind == "fate":
        key, seq = words[0], int(words[1])
        idx, term, committed_term, term_then = [int(word) for word in words[2:6]]
        fate = (FATE_HIDDEN if committed_term == 0 else FATE_OVERWRITTEN if committed_term != term
                else FATE_SAME_LEADER if term_then == term else FATE_LATER_LEADER)
        write_log.add_fate(key, seq, fate, (idx, term, term_then))
        raw["fates"].append([round(t, 4), node, idx, term, committed_term, term_then])

    elif kind == "snap_read":
        raw["snaps"].append([round(t, 4), "read", node] + [int(word) for word in words[:3]])

    elif kind == "snap_installed":
        counts[kind] += 1
        add_event(t, node, kind)
        raw["snaps"].append([round(t, 4), "installed", node] + [int(word) for word in words[:3]] + [0] * (3 - len(words[:3])))

    elif kind == "elec":
        term = int(words[0])
        terms.append((node, term))
        elections.append((t, node, term))
        set_role(t, node, CANDIDATE, term)

    elif kind == "prevote":
        prevotes.append((t, node, int(words[0])))

    elif kind == "leader":
        term = int(words[0])
        wins.append((term, node))
        crowned.append((t, node, term))
        set_role(t, node, LEADER, term)

    elif kind == "vote":
        term, candidate = int(words[0]), int(words[1])
        terms.append((node, term))
        votes.append((node, term, candidate))

    elif kind == "hash":
        marks.append((node, int(words[0]), int(words[1])))

    elif kind == "snap_sent":
        counts[kind] += 1
        add_event(t, node, kind)
        raw["snaps"].append([round(t, 4), "sent", node, int(words[0]), 0, 0])

    elif kind == "booted":
        up[node] = True
        add_event(t, node, "up", int(words[2]))
        role_of[node] = (FOLLOWER, int(words[2]))
        raw["applied"].append([round(t, 4), node, f"alive {words[2]}"])

    elif kind in ("crash", "cut"):
        add_event(t, node, kind)
        if kind == "cut": raw["applied"].append([round(t, 4), node, "dead"])
    elif kind == "fault":
        add_event(t, node, words[0])
        raw["applied"].append([round(t, 4), node, m["msg"]])

def on_node_down(node):
    up[node] = False
    stats.pop(node, None)
    role_of.pop(node, None)
    add_event(now(), node, "down")
    raw["applied"].append([round(now(), 4), node, "dead"])

def raw_for_run(window):
    """everything explain.py needs to explain this run again later, as plain json"""
    out = {name: raw[name] for name in RAW_LISTS}
    out["acks"] = [round(t, 4) for t in acks]
    out["ack_nodes"] = list(ack_nodes)
    out["elections"] = [[round(t, 4), node, term] for t, node, term in elections]
    out["prevotes"] = [[round(t, 4), node, term] for t, node, term in prevotes]
    out["leaders"] = [[round(t, 4), node, term] for t, node, term in crowned]
    out["window"] = [round(t, 4) for t in window]
    return out

def heard_from(node, within=1.0):
    return node in stats and time.time() - stats[node]["at"] < within

def leader_now():
    leader = None
    for node, stat in stats.items():
        if not up[node] or stat["role"] != LEADER or not heard_from(node): continue
        if leader is None or stat["term"] > stats[leader]["term"]: leader = node
    return leader

def max_term():
    return max([stat["term"] for stat in stats.values()], default=0)

def first_term():
    first = {}
    for node, term in terms:
        first.setdefault(node, term)
    return max(first.values(), default=0)

def wrote(key, seq, outcome, began, ended, node):
    tick[outcome] += 1
    totals[outcome] += 1
    write_log.add_client(0, key, seq, outcome, began - t0, ended - t0, node)

    if outcome == "ok":
        ms = (ended - began) * 1000
        acks.append(ended - t0)
        ack_nodes.append(node)
        tick["lat"].append(ms)
        tick["served"] += 1
        acked.setdefault(key, array("q")).append(seq)

    else:
        remember_unacked(key, seq, outcome)

def probed(key, seq, outcome, began, ended, node):
    write_log.add_client(1, key, seq, outcome, began - t0, ended - t0, node)
    if outcome == "ok":
        acks.append(ended - t0)
        ack_nodes.append(node)
        tick["served"] += 1
        acked.setdefault(key, array("q")).append(seq)
    else:
        remember_unacked(key, seq, outcome)

def remember_unacked(key, seq, outcome):
    """no answer or IDK: the write may still land. any other answer promised it never will"""
    if outcome in ("timeout", "unknown"): maybe.setdefault(key, set()).add(seq)
    else: refused.setdefault(key, set()).add(seq)

def turned_away(outcome, server_end):
    """the node answered without the write going into any log: a follower named the leader, it knew no leader,
    or it stopped leading just before appending"""
    return (outcome in (OUTCOMES["redirect"], OUTCOMES["no_leader"])
            or (outcome == OUTCOMES["failed"] and server_end == W_LOST_BEFORE))

def client_writes(log, start, end):
    """client writes sent between start and end: how many got each answer, how many were turned away before any log
    took them, and the ms of the acked ones, sorted"""
    sent, lat, away = [0] * len(OUTCOMES), [], 0
    for kind, outcome, server_end, began, ended in zip(log.kind, log.outcome, log.server_end, log.began, log.ended):
        if kind != 0 or not start <= began <= end: continue
        sent[outcome] += 1
        if turned_away(outcome, server_end): away += 1
        if outcome == 0: lat.append((ended - began) * 1000)
    counts = {name: sent[code] for name, code in OUTCOMES.items()}
    counts["turned_away"] = away
    return counts, sorted(lat)

def find_outages(ack_times, start, end, min_gap, excluding=()):
    """gaps of over min_gap with no ack, minus the excluding spans (sorted, not overlapping: when no leader was
    possible). each piece left counts only if it is still over min_gap"""
    gaps = []
    last = start
    for t in ack_times:
        if t < start: continue
        if t > end: break
        if t - last > min_gap: gaps.append((last, t))
        last = t
    if end - last > min_gap: gaps.append((last, end))
    if not excluding: return gaps

    outages, i = [], 0
    for a, b in gaps:
        while i < len(excluding) and excluding[i][1] <= a: i += 1
        j = i
        while j < len(excluding) and excluding[j][0] < b:
            if excluding[j][0] - a > min_gap: outages.append((a, excluding[j][0]))
            a = max(a, excluding[j][1])
            j += 1
        if b - a > min_gap: outages.append((a, b))
    return outages

def pct(sorted_values, q):
    if not sorted_values: return None
    rank = max(1, math.ceil(q * len(sorted_values)))
    return sorted_values[rank - 1]

def viable(alive, links):
    for node in alive:
        peers = sum(1 for link in links if node in link and link <= alive)
        if peers + 1 >= MAJORITY: return True
    return False

def terms_with_two_leaders(wins):
    by_term = {}
    for term, node in wins:
        by_term.setdefault(term, set()).add(node)
    return sorted(term for term, nodes in by_term.items() if len(nodes) > 1)

def double_votes(votes):
    by_voter = {}
    for node, term, candidate in votes:
        by_voter.setdefault((node, term), set()).add(candidate)
    return sorted(voter for voter, candidates in by_voter.items() if len(candidates) > 1)

def term_went_back(seen):
    last = {}
    for node, term in seen:
        if term < last.get(node, 0): return (node, last[node], term)
        last[node] = term
    return None

def terms_from_nowhere(first, last, campaigns, restarts):
    return max(0, (last - first) - (campaigns + restarts))

def hash_conflicts(marks):
    by_idx = {}
    for node, idx, apply_hash in marks:
        by_idx.setdefault(idx, set()).add(apply_hash)
    return sorted(idx for idx, hashes in by_idx.items() if len(hashes) > 1)


def judge(nodes, conflicts):
    if conflicts: return "DIVERGED"

    by_applied = {}
    for node in nodes:
        if node is None: continue
        by_applied.setdefault(node["applied"], set()).add((node["hash"], node["digest"]))
    if any(len(states) > 1 for states in by_applied.values()): return "DIVERGED"

    if any(node is None for node in nodes): return "INCONCLUSIVE"
    if len(by_applied) > 1: return "LAGGING"
    if any(node["log_idx"] != node["applied"] for node in nodes): return "LAGGING"
    return "AGREE"

def judge_key(read, acked, maybe, refused=frozenset()):
    if read is None: return "lost" if acked else "ok"
    if not read.isdigit(): return "phantom"

    seq = int(read)
    if acked and seq == acked[-1]: return "ok"
    if seq in maybe: return "ok"
    if seq in acked: return "lost"
    if seq in refused: return "broken promise"
    return "phantom"
