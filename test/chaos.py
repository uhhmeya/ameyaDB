import asyncio
import math
import random
import time

import checks
from checks import NUM_NODES, ALL_LINKS

send_to_node = None
flags = ""
hard = True
election_ms = 1000

cuts = {}
gray = {}
disks = {}
told = {}
busy_until = {}
faults = []
changed = set()


def begin_run(new_flags, new_hard):
    global flags, hard, election_ms
    flags, hard = new_flags, new_hard
    election_ms = float(dict(flag.split("=", 1) for flag in flags.split() if "=" in flag).get("election_ms", 1000))
    for record in (cuts, gray, disks, told, busy_until):
        record.clear()
    del faults[:]
    changed.clear()


def link(a, b):
    return frozenset((a, b))

def island(node):
    return {l for l in ALL_LINKS if node in l}

def star(hub):
    return {l for l in ALL_LINKS if hub not in l}

def line(order):
    kept = {link(a, b) for a, b in zip(order, order[1:])}
    return set(ALL_LINKS) - kept

def split(side_a, side_b):
    return {link(a, b) for a in side_a for b in side_b}

def lottery(rng, p):
    return {l for l in ALL_LINKS if rng.random() < p}

def both_ways(a, b, knobs):
    return {(a, b): knobs, (b, a): knobs}


def wanted(node, cuts, gray, disks, hard):
    blocked, links = set(), {}

    for cut in cuts.values():
        for l in cut:
            if node not in l: continue
            (peer,) = l - {node}
            if hard: blocked.add(peer)
            else: links[peer] = (0, 0, 100)

    for fault in gray.values():
        for (sender, receiver), (delay, jitter, drop) in fault.items():
            if sender != node: continue
            old = links.get(receiver, (0, 0, 0))
            links[receiver] = (max(old[0], delay), max(old[1], jitter), max(old[2], drop))

    stall = max([fault.get(node, 0) for fault in disks.values()], default=0)

    allowed = "".join(str(peer) for peer in range(NUM_NODES) if peer != node and peer not in blocked)
    if len(allowed) == NUM_NODES - 1: allowed = "all"
    if allowed == "": allowed = "none"
    return allowed, links, stall

async def tell(node, again=False):
    allowed, links, stall = wanted(node, cuts, gray, disks, hard)
    old_allowed, old_links, old_stall = (None, {}, 0) if again else told.get(node, (None, {}, 0))

    if allowed != old_allowed:
        await send_to_node(node, "connect " + allowed)
    for peer in range(NUM_NODES):
        knobs = links.get(peer, (0, 0, 0))
        if peer != node and knobs != old_links.get(peer, (0, 0, 0)):
            await send_to_node(node, "link %d %d %d %d" % ((peer,) + knobs))
    if stall != old_stall:
        await send_to_node(node, "disk %d" % stall)

    told[node] = (allowed, links, stall)

async def tell_everyone():
    for node in range(NUM_NODES):
        await tell(node)

async def wake(node):
    await send_to_node(node, "flags " + flags)
    await tell(node, again=True)


def record(label, kind, nodes, deadly=False):
    leader = checks.leader_now()
    fault = {"id": len(faults), "label": label, "kind": kind, "nodes": list(nodes),
             "t0": round(checks.now(), 3), "t1": None, "term": checks.max_term(),
             "hit_leader": deadly and leader in nodes, "victim": leader}
    faults.append(fault)
    changed.add(fault["id"])
    return fault

async def start(label, kind, nodes=(), cut=None, slow=None, stall=None, deadly=False):
    fault = record(label, kind, nodes, deadly)
    if cut: cuts[fault["id"]] = set(cut)
    if slow: gray[fault["id"]] = dict(slow)
    if stall: disks[fault["id"]] = dict(stall)
    await tell_everyone()
    return fault

async def stop(fault):
    for active in (cuts, gray, disks):
        active.pop(fault["id"], None)
    fault["t1"] = round(checks.now(), 3)
    changed.add(fault["id"])
    await tell_everyone()

async def hold(seconds, label, kind, nodes=(), cut=None, slow=None, stall=None, deadly=False):
    fault = await start(label, kind, nodes, cut, slow, stall, deadly)
    await asyncio.sleep(seconds)
    await stop(fault)

def is_busy(node):
    return not checks.up[node] or busy_until.get(node, 0) > time.time()

async def crash(node, seconds):
    if is_busy(node): return None
    fault = record("crash node%d for %.1fs" % (node, seconds), "crash", [node], deadly=True)
    fault["t1"] = round(fault["t0"] + seconds, 3)
    busy_until[node] = time.time() + seconds
    checks.up[node] = False
    await send_to_node(node, "terminate %.2f" % seconds)
    return fault

async def pause(node, ms):
    if is_busy(node): return None
    fault = record("freeze node%d for %dms" % (node, ms), "pause", [node], deadly=ms >= election_ms)
    fault["t1"] = round(fault["t0"] + ms / 1000, 3)
    busy_until[node] = time.time() + ms / 1000
    await send_to_node(node, "pause %d" % ms)
    return fault

async def limp(node, stop_ms, run_ms, seconds):
    if is_busy(node): return None
    fault = record("node%d limps: frozen %dms of every %dms" % (node, stop_ms, stop_ms + run_ms), "limp", [node])
    fault["t1"] = round(fault["t0"] + seconds, 3)
    await send_to_node(node, "limp %d %d %d" % (stop_ms, run_ms, seconds * 1000))
    return fault

async def heal():
    for active in (cuts, gray, disks):
        active.clear()
    for fault in faults:
        if fault["t1"] is None:
            fault["t1"] = round(checks.now(), 3)
            changed.add(fault["id"])
    await tell_everyone()

def take_changed():
    news = [faults[fault_id] for fault_id in sorted(changed)]
    changed.clear()
    return news


def dead_links():
    dead = set()
    for cut in cuts.values():
        dead |= cut
    for fault in gray.values():
        for (sender, receiver), (delay, jitter, drop) in fault.items():
            if drop >= 100: dead.add(link(sender, receiver))
    return dead

def viable_now():
    alive = {node for node in range(NUM_NODES) if checks.up[node] and busy_until.get(node, 0) < time.time()}
    return checks.viable(alive, set(ALL_LINKS) - dead_links())

def link_codes():
    all_cuts = set()
    for cut in cuts.values():
        all_cuts |= cut

    codes = ""
    for sender in range(NUM_NODES):
        for receiver in range(NUM_NODES):
            delay, drop = 0, 0
            for fault in gray.values():
                knobs = fault.get((sender, receiver), (0, 0, 0))
                delay, drop = max(delay, knobs[0]), max(drop, knobs[2])

            if sender == receiver: codes += "-"
            elif link(sender, receiver) in all_cuts: codes += "1" if hard else "2"
            elif drop >= 100: codes += "2"
            elif drop > 0: codes += "3"
            elif delay > 0: codes += "4"
            else: codes += "0"
    return codes


async def wait_for_leader(timeout=15):
    give_up = time.time() + timeout
    while time.time() < give_up:
        leader = checks.leader_now()
        if leader is not None: return leader
        await asyncio.sleep(0.05)
    return 0

def victim(rng, leader_bias=0.5):
    aim, anyone = rng.random(), rng.randrange(NUM_NODES)
    leader = checks.leader_now()
    return leader if leader is not None and aim < leader_bias else anyone

def others(rng, *taken):
    rest = [node for node in range(NUM_NODES) if node not in taken]
    rng.shuffle(rest)
    return rest

def log_uniform(rng, lo, hi):
    return math.exp(rng.uniform(math.log(lo), math.log(hi)))

def how_long(rng, cap, lo=0.3, hi=15):
    return max(0.2, min(cap, log_uniform(rng, lo, hi)))


async def rand_crash(rng, cap):
    seconds = how_long(rng, cap, 0.3, 12)
    if await crash(victim(rng), seconds): await asyncio.sleep(seconds)

async def rand_majority_crash(rng, cap):
    seconds = how_long(rng, cap, 1, 6)
    for node in others(rng)[:3]:
        await crash(node, seconds)
    await asyncio.sleep(seconds)

async def rand_island(rng, cap):
    node = victim(rng)
    await hold(how_long(rng, cap), "node%d cut off from everyone" % node, "partition", [node], cut=island(node), deadly=True)

async def rand_split(rng, cap):
    nodes = others(rng)
    await hold(how_long(rng, cap), "split %s | %s" % (nodes[:2], nodes[2:]), "partition", nodes[:2], cut=split(nodes[:2], nodes[2:]), deadly=True)

async def rand_links(rng, cap):
    cut = lottery(rng, 0.3)
    await hold(how_long(rng, cap), "%d random links cut" % len(cut), "partition", [], cut=cut)

async def rand_shape(rng, cap):
    nodes = others(rng)
    if rng.random() < 0.5:
        await hold(how_long(rng, cap), "star around node%d" % nodes[0], "partition", [], cut=star(nodes[0]))
    else:
        await hold(how_long(rng, cap), "chain " + "-".join(map(str, nodes)), "partition", [], cut=line(nodes))

async def rand_flap(rng, cap):
    a, b = others(rng)[:2]
    give_up = time.time() + how_long(rng, cap, 2, 15)
    while time.time() < give_up:
        await hold(rng.uniform(0.1, 0.8), "link %d-%d flaps" % (a, b), "partition", [], cut={link(a, b)})
        await asyncio.sleep(rng.uniform(0.1, 0.8))

async def rand_pause(rng, cap):
    ms = int(min(cap * 1000, log_uniform(rng, 100, 5000)))
    if await pause(victim(rng), ms): await asyncio.sleep(ms / 1000)

async def rand_limp(rng, cap):
    seconds = int(how_long(rng, cap, 2, 15)) + 1
    if await limp(victim(rng), rng.choice([40, 80, 120, 200]), 20, seconds): await asyncio.sleep(seconds)

async def rand_slow(rng, cap):
    node, delay = victim(rng), int(log_uniform(rng, 20, 800))
    slow = {(node, peer): (delay, delay // 3, 0) for peer in range(NUM_NODES) if peer != node}
    await hold(how_long(rng, cap), "everything node%d sends is %dms late" % (node, delay), "gray", [node], slow=slow)

async def rand_lossy(rng, cap):
    node, drop = victim(rng), rng.randint(5, 60)
    slow = {}
    for peer in range(NUM_NODES):
        if peer != node: slow.update(both_ways(node, peer, (0, 0, drop)))
    await hold(how_long(rng, cap), "node%d's links lose %d%% of msgs" % (node, drop), "gray", [node], slow=slow)

async def rand_one_way(rng, cap):
    node = victim(rng)
    if rng.random() < 0.5:
        slow = {(peer, node): (0, 0, 100) for peer in range(NUM_NODES) if peer != node}
        await hold(how_long(rng, cap), "node%d goes deaf: it sends, nothing reaches it" % node, "one way", [node], slow=slow, deadly=True)
    else:
        slow = {(node, peer): (0, 0, 100) for peer in range(NUM_NODES) if peer != node}
        await hold(how_long(rng, cap), "node%d goes mute: it hears, nothing it sends arrives" % node, "one way", [node], slow=slow, deadly=True)

async def rand_disk(rng, cap):
    node, stall = victim(rng), int(log_uniform(rng, 5, 300))
    await hold(how_long(rng, cap), "node%d's disk takes %dms per write" % (node, stall), "gray", [node], stall={node: stall})

MENU = [
    (rand_crash, 3), (rand_majority_crash, 0.5), (rand_island, 2), (rand_split, 2), (rand_links, 2),
    (rand_shape, 1), (rand_flap, 1.5), (rand_pause, 2), (rand_limp, 1), (rand_slow, 2),
    (rand_lossy, 1.5), (rand_one_way, 1.5), (rand_disk, 1.5),
]

def plan_faults(rng, seconds, gap):
    plan, at = [], 0.0
    while True:
        at += rng.expovariate(1 / gap)
        if seconds - at < 1: return plan
        fault = rng.choices([f for f, weight in MENU], [weight for f, weight in MENU])[0]
        plan.append((at, fault, rng.getrandbits(48)))

async def random_chaos(rng, seconds, gap):
    began = time.time()
    running = []
    for at, fault, fault_seed in plan_faults(rng, seconds, gap):
        await asyncio.sleep(max(0.0, began + at - time.time()))
        running.append(asyncio.create_task(fault(random.Random(fault_seed), seconds - at)))
    await asyncio.gather(*running)
