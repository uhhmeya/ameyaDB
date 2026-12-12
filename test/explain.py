"""Turns one run's records into answers: what caused downtime, why each election happened, why writes failed, where write time went.

Everything here is a pure function of the run's records, so a saved run can be explained again later:
    python3 explain.py runs/<id>/raw.json      or      python3 explain.py <downloaded run>.json
"""

import bisect
import json
import sys
import traceback

import checks
from checks import NUM_NODES, MAJORITY, FOLLOWER, CANDIDATE, LEADER
from checks import (W_COMMITTED, W_NOT_LEADER, W_NO_LEADER, W_STEPPED_DOWN, W_COMMIT_TIMEOUT, W_LOST_BEFORE, W_OVERWRITTEN,
                    FATE_OVERWRITTEN, FATE_SAME_LEADER, FATE_LATER_LEADER)

RAW_KEYS = ("acks", "ack_nodes", "changes", "elections", "prevotes", "leaders", "votes_in", "votes_back", "noops", "ready",
            "stats", "wires", "applied", "snaps", "stalls", "fates")

WORKING_SEC = checks.OUTAGE_MIN_SEC
EPS = 1e-6
CARRY_SEC = 0.1
MSG_CAUSES = ("vreq", "vres", "ae", "aeres", "snap")

CAUSES = [
    ("test_stalled", "test stalled", "other", "the harness itself was frozen, not the cluster"),
    ("reconnecting", "reconnecting", "recovery", "engine: the links allowed a majority but the TCP connections were not open yet"),
    ("removed_leader", "working leader removed", "raft", "PreVote: a working leader stepped down to a term from an election that did not need to happen, counted while that leader could still have served"),
    ("cant_hear", "leader can't hear", "raft", "CheckQuorum: followers kept hearing the leader, the leader heard fewer than 2 of them"),
    ("noticing", "failure detection", "recovery", "election timeout: no node that followed the lost leader had timed out yet"),
    ("election_delay", "election delay", "recovery", "a node noticed, but none that could win had started an election yet"),
    ("electing", "first election", "recovery", "the first election that could win was still running"),
    ("retrying", "extra election rounds", "recovery", "the first election ended without a winner (split vote, lost msgs, log rule)"),
    ("catching_up", "catching up", "recovery", "engine: the leader's followers were missing entries (snapshot or log)"),
    ("slow_commits", "slow commits", "recovery", "gray failure: a slow disk, a frozen-in-bursts node, or a slow or lossy link held commits up"),
    ("first_write", "new leader's first write", "recovery", "the new leader was ready but no client write had finished yet"),
    ("unknown", "unknown", "other", "none of the rules fit: more logging needed"),
]
CAUSE_KEYS = [key for key, *_ in CAUSES]

CLASSES = [
    ("necessary", "necessary", "no working leader, could win, the first such election in this gap"),
    ("retry", "retry", "no working leader, could win, an earlier one already started in this gap"),
    ("harmless", "unnecessary but harmless", "a working leader existed and this election never knocked it out"),
    ("removed_leader", "removed a working leader", "its term made a working leader step down"),
    ("hopeless", "hopeless", "no working leader and this node could not reach a majority both ways"),
]


class Timeline:
    def __init__(self, default):
        self.times, self.values, self.default = [], [], default

    def set(self, t, value):
        if self.times and t < self.times[-1]:
            i = bisect.bisect_right(self.times, t)
            self.times.insert(i, t)
            self.values.insert(i, value)
        else:
            self.times.append(t)
            self.values.append(value)

    def at(self, t):
        i = bisect.bisect_right(self.times, t) - 1
        return self.values[i] if i >= 0 else self.default


class Election:
    def __init__(self, t, node, term):
        self.t, self.node, self.term = t, node, term
        self.end, self.won = float("inf"), False
        self.winnable = False
        self.kind = None
        self.removed = []

    def running(self, t):
        return self.t <= t < self.end


def everyone_but(node):
    return frozenset(peer for peer in range(NUM_NODES) if peer != node)


class Lead:
    """one term's leader: when it won, where it put its no-op, when that no-op committed, and its log (last index,
    last term) when it asked for votes"""
    __slots__ = ("node", "won", "noop_idx", "ready", "cand")

    def __init__(self, node, won):
        self.node, self.won = node, won
        self.noop_idx, self.ready, self.cand = None, None, None

    def lacked(self, idx, term):
        """True: its log had no entry of `term` at idx, so its no-op committing would have overwritten the one there.
        False: it had that entry. None: the notes can't tell"""
        if self.noop_idx is not None and self.noop_idx <= idx: return True
        if self.cand is None: return None
        last_idx, last_term = self.cand
        if last_idx < idx or last_term < term: return True
        if last_term == term: return False
        return None


class Leaders:
    """every term's leader. finds the edge case where an old leader's uncommitted entry survives only because the newer
    leader that lacked it was lost before its no-op committed, and a node that still had the entry led next"""

    def __init__(self, raw):
        self.by_term = {}
        for t, node, old_term, new_term, old_role, new_role, *_ in raw.get("changes", []):
            if new_role == LEADER and old_role != LEADER: self.won(new_term, node, t)
        for t, node, term in raw.get("leaders", []): self.won(term, node, t)
        for t, node, term, idx in raw.get("noops", []):
            lead = self.won(term, node, t)
            if lead: lead.noop_idx = idx
        for t, node, term, idx in raw.get("ready", []):
            lead = self.by_term.get(term)
            if not lead or lead.node != node: continue
            if lead.ready is None or t < lead.ready: lead.ready = t
            if lead.noop_idx is None: lead.noop_idx = idx
        for row in raw.get("votes_in", []):
            if len(row) < 11 or row[5] != 1: continue
            lead = self.by_term.get(row[3])
            if lead and lead.node == row[2]: lead.cand = (row[9], row[10])

    def won(self, term, node, t):
        lead = self.by_term.get(term)
        if lead is None: lead = self.by_term[term] = Lead(node, t)
        elif lead.node != node: return None
        lead.won = min(lead.won, t)
        return lead

    def path(self, idx, term, term_then):
        """how an entry from `term` at log index idx came to be committed by a later term. "rescued": a leader in between
        lacked it and was lost before its no-op committed. "had_it": no leader in between lacked it. "unclear": the
        notes can't tell. also returns the terms of the leaders that lacked it"""
        committer = min((later for later, lead in self.by_term.items() if later > term and lead.ready is not None
                         and lead.noop_idx is not None and lead.noop_idx > idx), default=term_then)
        lost = [(between, lead) for between, lead in self.by_term.items() if term < between < committer and lead.ready is None]
        lacked = [between for between, lead in lost if lead.lacked(idx, term)]
        if lacked: return "rescued", lacked
        if any(lead.lacked(idx, term) is None for _, lead in lost): return "unclear", []
        return "had_it", []

    def stats(self, start, end, rescuers):
        """the leaders that won between start and end: how many were lost before their no-op committed, how many of
        those let an older entry survive, and how long winning to no-op committed took (the window a loss must hit)"""
        won = [(term, lead) for term, lead in self.by_term.items() if start <= lead.won <= end]
        ms = sorted(max(0.0, lead.ready - lead.won) * 1000 for _, lead in won if lead.ready is not None)
        pct = lambda q: None if not ms else round(checks.pct(ms, q), 3)
        return {"won": len(won), "lost_before_noop": sum(lead.ready is None for _, lead in won),
                "rescuers": sum(term in rescuers for term, _ in won), "noop_p50_ms": pct(0.5), "noop_p99_ms": pct(0.99)}


class Model:
    """what was true at any moment: who was alive, which links worked, who each node followed, who acked"""

    def __init__(self, raw):
        n = range(NUM_NODES)
        self.alive = [Timeline(True) for _ in n]
        self.frozen = [Timeline(False) for _ in n]
        self.limping = [[] for _ in n]
        self.allowed = [Timeline(everyone_but(node)) for node in n]
        self.knobs = [[Timeline((0, 0, 0)) for _ in n] for _ in n]
        self.disk = [Timeline(0) for _ in n]
        self.state = [Timeline((0, FOLLOWER, -1)) for _ in n]
        self.wire = [[Timeline(True) for _ in n] for _ in n]
        self.has_wires = bool(raw.get("wires"))
        self.breaks = set()

        for t, node, text in sorted(raw.get("applied", []), key=lambda row: row[0]):
            self.apply(t, node, text)
        for t, node, peer, up in sorted(raw.get("wires", [])):
            self.wire[node][peer].set(t, bool(up))
            self.breaks.add(t)

        self.changes = [[] for _ in n]
        self.won_at, self.ready_at = {}, {}
        for row in sorted(raw.get("changes", []), key=lambda row: row[0]):
            t, node, old_term, new_term, old_role, new_role, leader, cause, sender = row
            self.state[node].set(t, (new_term, new_role, leader))
            self.changes[node].append(row)
            if new_role == LEADER and old_role != LEADER: self.won_at[(node, new_term)] = t
            self.breaks.add(t)
        for t, node, term, idx in raw.get("ready", []):
            self.ready_at.setdefault((node, term), t)
            self.breaks.add(t)

        self.stat_times = [[] for _ in n]
        self.stat_rows = [[] for _ in n]
        for row in sorted(raw.get("stats", []), key=lambda row: row[0]):
            self.stat_times[row[1]].append(row[0])
            self.stat_rows[row[1]].append(row)
            self.breaks.add(row[0])

        acks = raw.get("acks", [])
        ack_nodes = raw.get("ack_nodes", [])
        self.acks = list(acks)
        self.ack_nodes = list(ack_nodes)
        self.node_acks = [[] for _ in n]
        for t, node in zip(acks, ack_nodes):
            if 0 <= node < NUM_NODES: self.node_acks[node].append(t)

        self.snap_sent = []
        self.snap_done = [[] for _ in n]
        for row in raw.get("snaps", []):
            t, kind, node = row[0], row[1], row[2]
            if kind in ("sent", "read"): self.snap_sent.append((t, node, row[3]))
            elif kind == "installed": self.snap_done[node].append(t)
            self.breaks.add(t)
        for times in self.snap_done: times.sort()

        self.stalls = sorted(tuple(span) for span in raw.get("stalls", []))
        for t0, t1 in self.stalls: self.breaks.update((t0, t1))
        self.leaders = Leaders(raw)

    def apply(self, t, node, text):
        words = text.split()
        if not words or not 0 <= node < NUM_NODES: return
        kind = words[0]
        self.breaks.add(t)
        if kind == "dead":
            # the next process starts with no link knobs or disk stall. it applies new ones before it says "booted"
            self.alive[node].set(t, False)
            self.allowed[node].set(t, everyone_but(node))
            self.disk[node].set(t, 0)
            for peer in range(NUM_NODES):
                self.knobs[node][peer].set(t, (0, 0, 0))
                self.wire[node][peer].set(t, False)
        elif kind == "alive":
            self.alive[node].set(t, True)
            self.frozen[node].set(t, False)
            for peer in range(NUM_NODES): self.wire[node][peer].set(t, False)
            if len(words) > 1: self.state[node].set(t, (int(words[1]), FOLLOWER, -1))
        elif kind == "connect" and len(words) > 1:
            peers = words[1]
            allowed = everyone_but(node) if peers == "all" else frozenset() if peers == "none" \
                else frozenset(int(c) for c in peers if c.isdigit() and int(c) != node)
            self.allowed[node].set(t, allowed)
        elif kind == "link" and len(words) >= 5:
            knobs = (int(words[2]), int(words[3]), int(words[4]))
            for peer in range(NUM_NODES):
                if peer != node and words[1] in ("all", str(peer)): self.knobs[node][peer].set(t, knobs)
        elif kind == "disk" and len(words) > 1:
            self.disk[node].set(t, int(words[1]))
        elif kind == "pause" and len(words) > 1:
            self.frozen[node].set(t, True)
            self.frozen[node].set(t + int(words[1]) / 1000, False)
            self.breaks.add(t + int(words[1]) / 1000)
        elif kind == "limp" and len(words) > 3:
            self.limping[node].append((t, t + int(words[3]) / 1000))
            self.breaks.add(t + int(words[3]) / 1000)

    def up(self, node, t):
        return self.alive[node].at(t) and not self.frozen[node].at(t)

    def link_ok(self, a, b, t):
        """the fault record says a msg from a can reach b"""
        return (self.up(a, t) and self.up(b, t) and b in self.allowed[a].at(t) and a in self.allowed[b].at(t)
                and self.knobs[a][b].at(t)[2] < 100)

    def both_ways(self, a, b, t):
        return self.link_ok(a, b, t) and self.link_ok(b, a, t)

    def wired(self, a, b, t):
        return not self.has_wires or (self.wire[a][b].at(t) and self.wire[b][a].at(t))

    def reach(self, a, b, t):
        return self.both_ways(a, b, t) and self.wired(a, b, t)

    def could_lead_net(self, node, t):
        return self.up(node, t) and sum(self.both_ways(node, peer, t) for peer in range(NUM_NODES) if peer != node) + 1 >= MAJORITY

    def could_lead(self, node, t):
        return self.up(node, t) and sum(self.reach(node, peer, t) for peer in range(NUM_NODES) if peer != node) + 1 >= MAJORITY

    def acked_by(self, node, t):
        times = self.node_acks[node]
        i = bisect.bisect_right(times, t)
        return i > 0 and times[i - 1] > t - WORKING_SEC

    def working_leader(self, t):
        best = None
        for node in range(NUM_NODES):
            term, role, leader = self.state[node].at(t)
            if role != LEADER or not self.up(node, t) or not self.acked_by(node, t) or not self.could_lead(node, t): continue
            if best is None or term > best[0]: best = (term, node)
        return None if best is None else best[1]

    def counter_ok(self, node, peer, t):
        """did node get anything from peer in the stat interval around t. unknown counts as yes"""
        times, rows = self.stat_times[node], self.stat_rows[node]
        i = bisect.bisect_left(times, t)
        if i >= len(rows): i = len(rows) - 1
        if i < 1: return True
        now, before = rows[i][8 + peer], rows[i - 1][8 + peer]
        if now is None or before is None or now < before: return True
        return now > before

    def hears(self, node, peer, t):
        return self.link_ok(peer, node, t) and self.counter_ok(node, peer, t)

    def followers(self, leader, t):
        term = self.state[leader].at(t)[0]
        return [node for node in range(NUM_NODES) if node != leader and self.up(node, t)
                and self.state[node].at(t) == (term, FOLLOWER, leader) and self.hears(node, leader, t)]

    def followed_leader(self, t):
        best = None
        for node in range(NUM_NODES):
            term, role, leader = self.state[node].at(t)
            if role != LEADER or not self.up(node, t): continue
            followers = self.followers(node, t)
            if len(followers) + 1 >= MAJORITY and (best is None or term > best[0]): best = (term, node, followers)
        return (None, []) if best is None else (best[1], best[2])

    def stat_near(self, node, t):
        """the stat that closes the interval around t, else the latest one"""
        times, rows = self.stat_times[node], self.stat_rows[node]
        if not rows: return None
        i = bisect.bisect_left(times, t)
        return rows[min(i, len(rows) - 1)]

    def snapshot_to(self, follower, t):
        for sent_at, leader, to in reversed(self.snap_sent):
            if sent_at > t or to != follower: continue
            if t - sent_at > 60: return False
            done = self.snap_done[follower]
            i = bisect.bisect_right(done, sent_at)
            return i >= len(done) or done[i] > t
        return False

    def gray(self, nodes, leader, t):
        tags = []
        for node in nodes:
            if self.disk[node].at(t) > 0: tags.append("slow disk" if node == leader else "slow disk on a follower")
            if any(t0 <= t < t1 for t0, t1 in self.limping[node]): tags.append("limping" if node == leader else "a follower limping")
        for node in nodes:
            if node == leader: continue
            for a, b in ((leader, node), (node, leader)):
                delay, jitter, drop = self.knobs[a][b].at(t)
                if delay > 0: tags.append("slow link")
                if 0 < drop < 100: tags.append("lossy link")
        return sorted(set(tags))

    def in_stall(self, t):
        i = bisect.bisect_right(self.stalls, (t, float("inf"))) - 1
        return i >= 0 and self.stalls[i][0] <= t < self.stalls[i][1]


def build_elections(raw, model):
    elections = [Election(t, node, term) for t, node, term in sorted(raw.get("elections", []))]
    by_node_term = {}
    leaders = {(node, term) for t, node, term in raw.get("leaders", [])}
    for election in elections:
        by_node_term[(election.node, election.term)] = election
        for row in model.changes[election.node]:
            t, node, old_term, new_term, old_role, new_role = row[:6]
            if t < election.t or (new_term == election.term and new_role == CANDIDATE): continue
            election.end = t
            election.won = new_role == LEADER and new_term == election.term
            break
        alive = model.alive[election.node]
        i = bisect.bisect_right(alive.times, election.t)
        for t, value in zip(alive.times[i:], alive.values[i:]):
            if not value and t < election.end:
                election.end, election.won = t, False
                break
        if not model.changes[election.node] and (election.node, election.term) in leaders: election.won = True
        election.winnable = model.could_lead(election.node, election.t)
    return elections, by_node_term


def trace(model, by_node_term, node, term, t, depth=0):
    """which election made `term`: follow who passed the term to whom back to the node that started it"""
    if not 0 <= node < NUM_NODES or depth > 12: return None
    for row in reversed(model.changes[node]):
        when, _, old_term, new_term, old_role, new_role, leader, cause, sender = row
        if when > t or new_term != term or old_term >= term: continue
        if cause == "timeout": return by_node_term.get((node, term))
        return trace(model, by_node_term, sender, term, when, depth + 1)
    return by_node_term.get((node, term))


def find_removals(model, by_node_term):
    removals = []
    for node in range(NUM_NODES):
        for row in model.changes[node]:
            t, _, old_term, new_term, old_role, new_role, leader, cause, sender = row
            if old_role != LEADER or new_role == LEADER or new_term <= old_term or cause not in MSG_CAUSES: continue
            if model.working_leader(t - EPS) != node: continue
            election = trace(model, by_node_term, sender, new_term, t)
            if election is None: continue
            election.removed.append(t)
            removals.append((t, node, election))
    return removals


def classify(model, elections, acks):
    winnable_in_gap = []
    for election in elections:
        if election.removed:
            election.kind = "removed_leader"
        elif model.working_leader(election.t - EPS) is not None:
            election.kind = "harmless"
        elif not election.winnable:
            election.kind = "hopeless"
        else:
            last_ack = bisect.bisect_right(acks, election.t) - 1
            since = acks[last_ack] if last_ack >= 0 else float("-inf")
            earlier = any(other.t > since for other in winnable_in_gap)
            election.kind = "retry" if earlier else "necessary"
        if election.kind in ("necessary", "retry"): winnable_in_gap.append(election)


class Decider:
    """the rules that give each moment of an outage one cause"""

    def __init__(self, model, elections, prevotes=()):
        self.model = model
        self.elections = [election for election in elections if election.winnable]
        self.starts = [election.t for election in self.elections]
        self.tries = sorted([(election.t, election.node) for election in elections] + [(row[0], row[1]) for row in prevotes])
        self.try_times = [t for t, node in self.tries]
        times = sorted(model.breaks)
        self.followed_times, self.followed = [], []
        for t in times:
            leader, _ = model.followed_leader(t + EPS)
            self.followed_times.append(t)
            self.followed.append(leader)

    def lost(self, t):
        """when the last followed leader before t stopped being followed, and who it was"""
        i = bisect.bisect_right(self.followed_times, t) - 1
        if i < 0: return float("-inf"), None
        while i >= 0 and self.followed[i] is None: i -= 1
        if i < 0 or i + 1 >= len(self.followed_times): return float("-inf"), None
        return self.followed_times[i + 1], self.followed[i]

    def noticed(self, t, since, lost_leader):
        """did a node still following the lost leader time out (a prevote or an election) between since and t"""
        for when, node in self.tries[bisect.bisect_right(self.try_times, since):bisect.bisect_right(self.try_times, t)]:
            term, role, leader = self.model.state[node].at(when - EPS)
            if lost_leader is None or (role == FOLLOWER and leader == lost_leader): return True
        return False

    def attempts(self, t, since):
        i = bisect.bisect_right(self.starts, t)
        found = [election for election in self.elections[max(0, i - 400):i] if election.t > since or election.end > since]
        return sorted(found, key=lambda election: election.t)

    def decide(self, t, outage):
        model = self.model
        if model.in_stall(t): return "test_stalled", ""
        if not any(model.could_lead(node, t) for node in range(NUM_NODES)): return "reconnecting", ""
        if outage["removal"] is not None and model.could_lead(outage["removal"][1], t):
            return "removed_leader", self.phase(t, outage)[0]
        return self.phase(t, outage)

    def phase(self, t, outage):
        """what the cluster was busy with: the rules after the ones that name a root cause"""
        model = self.model
        leader, followers = model.followed_leader(t)
        if leader is None:
            since, lost_leader = self.lost(t)
            attempts = self.attempts(t, since)
            if not attempts: return ("election_delay" if self.noticed(t, since, lost_leader) else "noticing"), ""
            winners = [election for election in attempts if election.won and election.end <= t]
            if winners: return ("electing" if winners[0] is attempts[0] else "retrying"), ""
            return ("electing" if attempts[0].running(t) else "retrying"), ""

        heard = [node for node in followers if model.hears(leader, node, t)]
        if len(heard) + 1 < MAJORITY: return "cant_hear", ""

        term = model.state[leader].at(t)[0]
        won_at = model.won_at.get((leader, term), float("-inf"))
        new_leader = won_at >= outage["t0"] - EPS
        ready = model.ready_at.get((leader, term), float("inf")) <= t
        row = model.stat_near(leader, t)
        caught = None
        if row is not None and row[3] == LEADER and row[2] == term and row[-1] is not None and row[0] - won_at >= 0.05:
            caught = [node for node in heard if row[13 + node] >= row[5]]
        behind = [node for node in heard if caught is not None and node not in caught]
        snapshot = any(model.snapshot_to(node, t) for node in (behind or heard))
        if (caught is not None and len(caught) + 1 < MAJORITY) or (new_leader and not ready and snapshot):
            return "catching_up", "snapshot" if snapshot else "log"
        tags = model.gray([leader] + heard, leader, t)
        if tags: return "slow_commits", "+".join(tags)
        if new_leader: return "first_write", "not ready yet" if not ready else ""
        return "unknown", ""


def no_leader_spans(model, window):
    """when the faults left no leader possible: no node up and linked both ways to enough others for a majority.
    that time is not downtime, and it is left out of availability"""
    w0, w1 = window[0], window[2]
    times = {w0, w1}
    for node in range(NUM_NODES):
        for timeline in [model.alive[node], model.frozen[node], model.allowed[node]] + model.knobs[node]:
            times.update(t for t in timeline.times if w0 < t < w1)
    times = sorted(times)
    spans = []
    for a, b in zip(times, times[1:]):
        if b <= a or any(model.could_lead_net(node, (a + b) / 2) for node in range(NUM_NODES)): continue
        if spans and spans[-1][1] == a: spans[-1] = (spans[-1][0], b)
        else: spans.append((a, b))
    return spans


def opener(model, outage, last_leader):
    a = outage["t0"]
    if outage["removal"] is not None:
        t, leader, election = outage["removal"]
        return f"node{election.node}'s election (term {election.term}) made working leader node{leader} step down"
    if last_leader is None: return "no leader was serving yet"
    later = a + WORKING_SEC
    if not model.alive[last_leader].at(later): return f"leader node{last_leader} crashed"
    if model.frozen[last_leader].at(later): return f"leader node{last_leader} froze"
    others = [node for node in range(NUM_NODES) if node != last_leader]
    reach_out = sum(model.link_ok(last_leader, node, later) for node in others) + 1
    hear_in = sum(model.link_ok(node, last_leader, later) for node in others) + 1
    if reach_out < MAJORITY <= hear_in: return f"leader node{last_leader} went mute: its msgs stopped reaching a majority"
    if hear_in < MAJORITY <= reach_out: return f"leader node{last_leader} went deaf: it stopped hearing a majority"
    down = [node for node in others if not model.up(node, later)]
    if len(down) + 1 >= MAJORITY: return f"{len(down)} other nodes went down"
    if not model.could_lead_net(last_leader, later): return f"leader node{last_leader} was cut off from the majority"
    term, role, _ = model.state[last_leader].at(later)
    if role != LEADER:
        for row in model.changes[last_leader]:
            if a - EPS <= row[0] <= later and row[4] == LEADER and row[5] != LEADER:
                return f"leader node{last_leader} stepped down (term {row[3]} via {row[7]} from node{row[8]})"
        return f"leader node{last_leader} stepped down"
    followers = model.followers(last_leader, later)
    if len(followers) + 1 < MAJORITY: return f"leader node{last_leader}'s followers stopped hearing it"
    if len([node for node in followers if model.hears(last_leader, node, later)]) + 1 < MAJORITY:
        return f"leader node{last_leader} stopped hearing its followers"
    return f"leader node{last_leader} stopped committing"


def attribute(model, decider, outages, removals):
    breaks = sorted(model.breaks)
    acks, ack_nodes = model.acks, model.ack_nodes
    segments, described = [], []
    for a, b in outages:
        i = bisect.bisect_right(acks, a + EPS) - 1
        last_leader = ack_nodes[i] if i >= 0 and abs(acks[i] - a) < 1e-6 else None
        removal = next((removal for removal in removals if removal[1] == last_leader and a - EPS <= removal[0] <= b), None)
        outage = {"t0": a, "t1": b, "removal": removal}

        cuts = [a] + [t for t in breaks[bisect.bisect_right(breaks, a):bisect.bisect_left(breaks, b)]] + [b]
        if a + WORKING_SEC < b: cuts = sorted(set(cuts + [a + WORKING_SEC]))
        pieces = []
        known = None
        for s0, s1 in zip(cuts, cuts[1:]):
            if s1 - s0 <= 0: continue
            cause, tag = decider.decide((s0 + s1) / 2, outage)
            if cause == "unknown" and known and known[0] in ("cant_hear", "slow_commits") and s0 - known[2] < CARRY_SEC:
                carry_end = min(s1, known[2] + CARRY_SEC)
                pieces.append([s0, carry_end, known[0], known[1]])
                if carry_end < s1: pieces.append([carry_end, s1, cause, tag])
                continue
            pieces.append([s0, s1, cause, tag])
            if cause != "unknown": known = (cause, tag, s1)
        merged = []
        for piece in pieces:
            if merged and merged[-1][2] == piece[2] and merged[-1][3] == piece[3] and abs(merged[-1][1] - piece[0]) < 1e-9:
                merged[-1][1] = piece[1]
            else:
                merged.append(piece)
        segments.extend(merged)
        by = {}
        for s0, s1, cause, tag in merged: by[cause] = by.get(cause, 0.0) + (s1 - s0)
        described.append({"t0": round(a, 3), "t1": round(b, 3), "opener": opener(model, outage, last_leader),
                          "by": {key: round(value, 4) for key, value in by.items()}})
    return segments, described


def explain(raw, log=None, healthy_per_sec=0.0):
    window = raw.get("window") or [0.0, 0.0, 0.0]
    acks = list(raw.get("acks", []))
    model = Model(raw)
    elections, by_node_term = build_elections(raw, model)
    removals = find_removals(model, by_node_term)
    classify(model, elections, acks)
    for election in elections: model.breaks.update(t for t in (election.t, election.end) if t != float("inf"))
    model.breaks.update(row[0] for row in raw.get("prevotes", []))

    spans = no_leader_spans(model, window)
    no_leader = sum(b - a for a, b in spans)
    outages = checks.find_outages(acks, window[0], window[2], checks.OUTAGE_MIN_SEC, spans)
    decider = Decider(model, elections, raw.get("prevotes", []))
    segments, described = attribute(model, decider, outages, removals)

    by_cause = {key: 0.0 for key in CAUSE_KEYS}
    count, longest = {key: 0 for key in CAUSE_KEYS}, {key: 0.0 for key in CAUSE_KEYS}
    for s0, s1, cause, tag in segments:
        by_cause[cause] += s1 - s0
        longest[cause] = max(longest[cause], s1 - s0)
    for outage in described:
        for cause in outage["by"]: count[cause] += 1
    oos = sum(b - a for a, b in outages)
    counted = window[2] - window[0] - no_leader

    in_window = [election for election in elections if window[0] <= election.t <= window[2]]
    classes = [{"key": key, "label": label, "about": about, "count": sum(e.kind == key for e in in_window),
                "won": sum(e.kind == key and e.won for e in in_window)} for key, label, about in CLASSES]

    return {
        "oos": oos,
        "no_leader": no_leader,
        "availability": 1 - oos / counted if counted > 0 else None,
        "by_cause": by_cause,
        "causes": [{"key": key, "label": label, "group": group, "fix": fix, "seconds": round(by_cause[key], 3),
                    "outages": count[key], "longest": round(longest[key], 3)} for key, label, group, fix in CAUSES],
        "segments": [[round(s0, 4), round(s1, 4), cause, tag] for s0, s1, cause, tag in segments],
        "outages": described,
        "elections": {
            "classes": classes,
            "list": [[round(e.t, 4), e.node, e.term, e.kind, int(e.won), int(e.winnable)] for e in elections],
        },
        "failover": failover(described),
        "votes": refused_votes(raw, window),
        "writes": explain_writes(log, model, segments, window, healthy_per_sec, oos, spans, raw.get("client_timeout", 1.0))
                  if log is not None else None,
    }


def headline(result):
    """the numbers worth comparing between runs, flat"""
    out = {f"oos_{cause['key']}": cause["seconds"] for cause in result["causes"]}
    availability = result["availability"]
    out.update({"availability": None if availability is None else round(availability, 4), "oos": round(result["oos"], 2),
                "no_leader": round(result["no_leader"], 2), "outages": len(result["outages"]),
                "longest_outage": round(max([o["t1"] - o["t0"] for o in result["outages"]], default=0), 2)})
    out.update({f"elections_{row['key']}": row["count"] for row in result["elections"]["classes"]})
    out.update({key: value for key, value in result["failover"].items() if key != "outages"})
    later = (result.get("writes") or {}).get("failed", {}).get("later_leader")
    if later:
        out["idk_rescued"] = later["rescued"]
        out["leaders_lost_before_noop"] = later["leaders"]["lost_before_noop"]
    return out


def add_to(summary, raw, log):
    """run the breakdown into a run's summary. if it crashes on data nobody planned for, keep the run and say why"""
    try:
        result = explain(raw, log, summary["metrics"]["healthy_per_sec"])
    except Exception:
        summary["explain_error"] = traceback.format_exc(limit=6)
        return
    summary["explain"] = result
    summary["metrics"].update(headline(result))


def failover(described):
    """medians over the outages that lost a leader. failure detection: until a follower of the lost leader timed out.
    election delay: until a node that could win started an election. election latency: until one won"""
    def median_ms(values):
        values = sorted(values)
        return round(values[len(values) // 2] * 1000) if values else None
    detect, delay, elect, back = [], [], [], []
    for outage in described:
        by = outage["by"]
        if not any(key in by for key in ("noticing", "election_delay", "electing", "retrying")): continue
        detect.append(by.get("noticing", 0.0))
        delay.append(by.get("election_delay", 0.0))
        elect.append(by.get("electing", 0.0) + by.get("retrying", 0.0))
        back.append(outage["t1"] - outage["t0"])
    return {"outages": len(back), "detect_ms": median_ms(detect), "delay_ms": median_ms(delay),
            "election_ms": median_ms(elect), "back_ms": median_ms(back)}


def refused_votes(raw, window):
    reasons = {}
    for row in raw.get("votes_in", []):
        if not window[0] <= row[0] <= window[2]: continue
        reasons[row[6]] = reasons.get(row[6], 0) + 1
    return reasons


PHASES = ("lock", "disk", "replication", "reply", "outside")
OUTCOME_NAMES = {code: name for name, code in checks.OUTCOMES.items()}
# what the node's own record says happened, by (what the client heard, how the write ended on the node)
SERVER_SAYS = {
    ("redirect", W_NOT_LEADER): "a follower named the leader",
    ("no_leader", W_NO_LEADER): "a follower that knew no leader",
    ("failed", W_LOST_BEFORE): "stopped leading just before appending",
    ("failed", W_OVERWRITTEN): "a newer leader's entry committed at its index",
    ("unknown", W_STEPPED_DOWN): 'leader stepped down while waiting for a majority and told client "IDK if your write went through" before the client hung up',
    ("unknown", W_COMMIT_TIMEOUT): 'leader couldn\'t reach quorum in 2 s and told client "IDK if your write went through" before the client hung up',
    ("timeout", W_COMMITTED): "committed, but the client hung up before the ACK",
    ("timeout", W_OVERWRITTEN): 'a newer leader\'s entry committed at its index, and client was told "your write did not go through" after the client hung up',
    ("timeout", W_STEPPED_DOWN): 'leader stepped down while waiting for a majority and told client "IDK if your write went through" after the client hung up',
    ("timeout", W_COMMIT_TIMEOUT): 'leader couldn\'t reach quorum in 2 s and told client "IDK if your write went through" after the client hung up',
    ("timeout", W_LOST_BEFORE): 'leader stopped leading before appending and told client "your write did not go through" after the client hung up',
}


def crashed_between(model, node, start, end):
    alive = model.alive[node]
    return any(start < t <= end and not up for t, up in zip(alive.times, alive.values))


def failure_reason(model, outcome, server_end, node, began, client_timeout):
    if outcome == "timeout" and server_end == -1:
        if not 0 <= node < NUM_NODES: return "no record from the node"
        if not model.up(node, began): return "node was down or frozen"
        if crashed_between(model, node, began, began + client_timeout): return "node crashed after client sent the write"
        return "no record from the node"
    if server_end == -1: return "no record from the node"
    return SERVER_SAYS.get((outcome, server_end), "other")


def final_fate(outcome, server_end, fate):
    """what finally happened to a write that got no ACK: "committed", "never" (it will never commit), or "unknown" """
    if server_end == W_COMMITTED: return "committed"
    if server_end in (W_NOT_LEADER, W_NO_LEADER, W_LOST_BEFORE, W_OVERWRITTEN): return "never"
    if outcome in ("redirect", "no_leader", "failed"): return "never"
    if fate in (FATE_SAME_LEADER, FATE_LATER_LEADER): return "committed"
    if fate == FATE_OVERWRITTEN: return "never"
    return "unknown"


def cause_at(segments, starts, t):
    i = bisect.bisect_right(starts, t) - 1
    if i >= 0 and segments[i][0] <= t < segments[i][1]: return segments[i][2]
    return "while serving"


def situation(model, leader, t, sent_now):
    tags = []
    term = model.state[leader].at(t)[0]
    won = model.won_at.get((leader, term))
    if won is not None and t - won < 1.0: tags.append("new leader (under 1 s)")
    followers = model.followers(leader, t)
    if len(followers) < NUM_NODES - 1: tags.append("a follower down or cut off")
    tags += model.gray([leader] + followers, leader, t)
    if any(model.snapshot_to(node, t) for node in range(NUM_NODES) if node != leader): tags.append("a snapshot being sent")
    if sent_now + 1 < MAJORITY: tags.append("waited behind an earlier batch")
    if model.in_stall(t): tags.append("the test itself stalled")
    return tags or ["nothing unusual"]


def explain_writes(log, model, segments, window, healthy_per_sec, oos, no_leader=(), client_timeout=2.5):
    """why client writes failed and what finally happened to them, where the time of acked ones went, and how much
    throughput the faults cost. no_leader: the spans when no leader was possible"""
    w0, w1 = window[0], window[2]
    starts = [segment[0] for segment in segments]
    span_starts = [span[0] for span in no_leader]

    def during_at(t):
        i = bisect.bisect_right(span_starts, t) - 1
        if i >= 0 and t < no_leader[i][1]: return "no leader possible"
        return cause_at(segments, starts, t)

    failed = {}
    came = {"had_it": 0, "rescued": 0, "unclear": 0}
    rescuers = set()
    for i in range(len(log)):
        if log.kind[i] != 0 or log.outcome[i] == 0 or not w0 <= log.began[i] <= w1: continue
        outcome = OUTCOME_NAMES[log.outcome[i]]
        reason = failure_reason(model, outcome, log.server_end[i], log.node[i], log.began[i], client_timeout)
        row = failed.setdefault((outcome, reason), {"outcome": outcome, "reason": reason, "count": 0, "during": {},
                                                    "turned_away": checks.turned_away(log.outcome[i], log.server_end[i]),
                                                    "committed": 0, "never": 0, "unknown": 0, "later_leader": 0})
        row["count"] += 1
        row[final_fate(outcome, log.server_end[i], log.fate[i])] += 1
        if log.fate[i] == FATE_LATER_LEADER:
            row["later_leader"] += 1
            entry = log.fate_entry.get(i)
            path, lacked = model.leaders.path(*entry) if entry else ("unclear", [])
            came[path] += 1
            rescuers.update(lacked)
        during = during_at(log.began[i])
        row["during"][during] = row["during"].get(during, 0) + 1

    def total_ms(i):
        return (log.ended[i] - log.began[i]) * 1000

    def phases_of(i):
        lock, disk, commit, reply = log.lock_ms[i], log.disk_ms[i], log.commit_ms[i], log.reply_ms[i]
        return lock, disk, commit, reply, max(0.0, total_ms(i) - (lock + disk + commit + reply))

    # row numbers of acked client writes, fastest first. a tuple per write would need ~300 MB per million writes
    acked = sorted((i for i in range(len(log)) if log.kind[i] == 0 and log.outcome[i] == 0 and log.server_end[i] == 0
                    and w0 <= log.ended[i] <= w1), key=total_ms)

    def band(name, lo_q, hi_q):
        if not acked: return None
        lo = int(lo_q * (len(acked) - 1))
        hi = max(lo + 1, int(round(hi_q * (len(acked) - 1))) + 1)
        rows = acked[lo:hi]
        sums = [0.0] * len(PHASES)
        for i in rows:
            for k, value in enumerate(phases_of(i)): sums[k] += value
        return {"name": name, "n": len(rows), "lo_ms": round(total_ms(rows[0]), 3), "hi_ms": round(total_ms(rows[-1]), 3),
                "total_ms": round(sum(total_ms(i) for i in rows) / len(rows), 3),
                "phases": {phase: round(sums[k] / len(rows), 3) for k, phase in enumerate(PHASES)}}
    bands = [band("p50", 0.45, 0.55), band("p90", 0.89, 0.91), band("p99", 0.985, 0.995), band("p99.9", 0.998, 0.9995), band("max", 1.0, 1.0)]

    def tags_of(rows):
        counts = {}
        for i in rows:
            for tag in situation(model, log.node[i], log.server_t[i] or log.began[i], log.sent_now[i]):
                counts[tag] = counts.get(tag, 0) + 1
        return counts

    sample = acked[::max(1, len(acked) // 3000)]
    in_all = tags_of(sample)

    def slowest_part(per):
        """the slowest 1 / per of acked writes: which phase was biggest, and what was going on"""
        part = {"n": 0, "threshold_ms": None, "dominant": {}, "during": []}
        if not acked: return part
        slow = acked[-max(1, -(-len(acked) // per)):]
        part["n"], part["threshold_ms"] = len(slow), round(total_ms(slow[0]), 3)
        for i in slow:
            phases = phases_of(i)
            phase = PHASES[max(range(len(PHASES)), key=lambda k: phases[k])]
            part["dominant"][phase] = part["dominant"].get(phase, 0) + 1
        in_slow = tags_of(slow)
        part["during"] = sorted(({"tag": tag, "slow": round(in_slow.get(tag, 0) / len(slow), 3),
                                  "all": round(in_all.get(tag, 0) / len(sample), 3)} for tag in set(in_slow) | set(in_all)),
                                key=lambda row: -row["slow"])
        return part

    slowest, slowest_tenth = slowest_part(100), slowest_part(1000)

    seconds = max(0.0, w1 - w0 - sum(b - a for a, b in no_leader))
    acked_count = sum(1 for i in range(len(log)) if log.kind[i] == 0 and log.outcome[i] == 0 and w0 <= log.ended[i] <= w1)
    expected = round(healthy_per_sec * seconds)
    in_outages = round(healthy_per_sec * oos)
    by_cause = {}
    for s0, s1, cause, tag in segments: by_cause[cause] = by_cause.get(cause, 0) + healthy_per_sec * (s1 - s0)

    return {
        "failed": {"total": sum(row["count"] for row in failed.values()), "client_timeout_s": client_timeout,
                   "rows": sorted(failed.values(), key=lambda row: -row["count"]),
                   "later_leader": dict(came, total=sum(came.values()), leaders=model.leaders.stats(w0, w1, rescuers))},
        "latency": {"n": len(acked), "bands": [b for b in bands if b], "slowest": slowest, "slowest_tenth": slowest_tenth},
        "throughput": {"healthy_per_sec": round(healthy_per_sec, 1), "seconds": round(seconds, 1), "expected": expected,
                       "acked": acked_count, "lost_in_outages": in_outages,
                       "lost_while_serving": max(0, expected - acked_count - in_outages),
                       "by_cause": {cause: round(value) for cause, value in by_cause.items()}},
    }


def main(path):
    with open(path) as f: saved = json.load(f)
    raw = saved.get("raw", saved)
    result = explain(raw)
    availability = "–" if result["availability"] is None else f"{result['availability'] * 100:.1f}%"
    print(f"downtime: {result['oos']:.2f}s, availability {availability}, not counted (no leader possible): {result['no_leader']:.2f}s")
    for cause in result["causes"]:
        if cause["seconds"] > 0: print(f"  {cause['seconds']:8.2f}s  {cause['label']:<28} {cause['outages']:>4} outages, longest {cause['longest']:.2f}s")
    print("elections:")
    for row in result["elections"]["classes"]:
        print(f"  {row['count']:6} {row['label']:<28} {row['won']} won")


if __name__ == "__main__":
    main(sys.argv[1])
