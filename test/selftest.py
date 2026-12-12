import random
import time

import chaos
import checks
import compare
import explain


def link(a, b):
    return frozenset((a, b))


def test_gap_between_acks_longer_than_threshold_is_an_outage():
    acks = [0.00, 0.05, 0.10, 1.10, 1.15, 2.00]
    assert checks.find_outages(acks, 0.0, 2.0, 0.1) == [(0.10, 1.10), (1.15, 2.00)]

def test_silence_before_first_ack_and_after_last_ack_counts():
    assert checks.find_outages([1.0, 1.05], 0.0, 3.0, 0.1) == [(0.0, 1.0), (1.05, 3.0)]

def test_no_acks_at_all_is_one_long_outage():
    assert checks.find_outages([], 2.0, 9.0, 0.1) == [(2.0, 9.0)]

def test_acks_outside_the_window_are_ignored():
    acks = [0.5, 1.0, 1.05, 1.1, 5.0]
    assert checks.find_outages(acks, 1.0, 1.1, 0.1) == []

def test_a_gap_is_cut_around_time_when_no_leader_was_possible():
    assert checks.find_outages([0.0, 3.0], 0.0, 3.0, 0.1, [(1.0, 2.5)]) == [(0.0, 1.0), (2.5, 3.0)]

def test_a_leftover_piece_of_100ms_or_less_is_not_an_outage():
    assert checks.find_outages([0.0, 2.05], 0.0, 2.05, 0.1, [(0.08, 2.0)]) == []

def test_one_gap_can_lose_several_no_leader_spans():
    assert checks.find_outages([0.0, 10.0], 0.0, 10.0, 0.1, [(1.0, 2.0), (4.0, 9.95)]) == [(0.0, 1.0), (2.0, 4.0)]

def test_an_ack_inside_a_no_leader_span_still_cuts_cleanly():
    assert checks.find_outages([0.0, 1.02, 5.0], 0.0, 5.0, 0.1, [(1.0, 4.0)]) == [(0.0, 1.0), (4.0, 5.0)]

def test_no_leader_spans_outside_every_gap_change_nothing():
    acks = [0.00, 0.05, 0.10, 1.10, 1.15, 2.00]
    assert checks.find_outages(acks, 0.0, 2.0, 0.1, [(0.0, 0.1)]) == [(0.10, 1.10), (1.15, 2.00)]


FULL_MESH = set(chaos.ALL_LINKS)

def test_full_mesh_is_viable():
    assert checks.viable({0, 1, 2, 3, 4}, FULL_MESH) is True

def test_star_is_viable_because_the_hub_reaches_a_majority():
    star = {link(2, 0), link(2, 1), link(2, 3), link(2, 4)}
    assert checks.viable({0, 1, 2, 3, 4}, star) is True

def test_pairs_only_is_not_viable():
    assert checks.viable({0, 1, 2, 3, 4}, {link(0, 1), link(2, 3)}) is False

def test_two_nodes_alive_is_not_viable_even_fully_connected():
    assert checks.viable({0, 1}, FULL_MESH) is False

def test_three_alive_and_connected_is_viable():
    assert checks.viable({0, 3, 4}, FULL_MESH) is True

def test_link_to_a_dead_node_does_not_count():
    assert checks.viable({0, 2}, {link(2, 0), link(2, 1)}) is False


def test_two_nodes_winning_the_same_term_is_caught():
    wins = [(3, 1), (3, 1), (4, 2), (4, 0), (5, 0)]
    assert checks.terms_with_two_leaders(wins) == [4]

def test_same_node_reporting_its_win_twice_is_fine():
    assert checks.terms_with_two_leaders([(7, 2), (7, 2)]) == []

def test_voting_for_two_candidates_in_one_term_is_caught():
    votes = [(0, 5, 1), (0, 5, 1), (0, 5, 2), (1, 5, 2), (1, 6, 3)]
    assert checks.double_votes(votes) == [(0, 5)]

def test_term_going_backwards_is_caught():
    seen = [(0, 1), (0, 2), (1, 5), (0, 1)]
    assert checks.term_went_back(seen) == (0, 2, 1)

def test_terms_that_only_go_up_are_fine():
    assert checks.term_went_back([(0, 1), (1, 1), (0, 4), (1, 9)]) is None

def test_a_term_can_only_be_reached_through_elections():
    assert checks.terms_from_nowhere(first=1, last=32, campaigns=32, restarts=0) == 0

def test_a_term_that_jumps_without_campaigns_is_caught():
    assert checks.terms_from_nowhere(first=1, last=105538689, campaigns=22, restarts=5) == 105538661

def test_each_restart_may_hide_one_campaign():
    assert checks.terms_from_nowhere(first=10, last=14, campaigns=2, restarts=2) == 0
    assert checks.terms_from_nowhere(first=10, last=15, campaigns=2, restarts=2) == 1

def test_two_hashes_for_one_index_is_caught():
    marks = [(0, 500, 111), (1, 500, 111), (2, 500, 999), (0, 1000, 222), (1, 1000, 222)]
    assert checks.hash_conflicts(marks) == [500]


def stat(node, role, seconds_in):
    return {"node": node, "type": "stat", "wall_us": (checks.t0 + seconds_in) * 1e6, "msg": "5 %d -1 10 10 10 0 99 31 0 0 0 0 0" % role}

def test_a_node_asking_for_prevotes_shows_up_as_its_own_role():
    checks.begin_run()
    checks.on_node_msg(stat(2, role=3, seconds_in=1.0))
    assert checks.events[-1][1:3] == [2, "precandidate"]

def test_a_precandidate_is_never_mistaken_for_the_leader():
    checks.begin_run()
    checks.on_node_msg(stat(2, role=3, seconds_in=1.0))
    assert checks.leader_now() is None and checks.wins == []

def test_prevote_rounds_are_counted_apart_from_elections():
    checks.begin_run()
    checks.on_node_msg({"node": 1, "type": "prevote", "wall_us": (checks.t0 + 2.0) * 1e6, "msg": "7"})
    t, node, term = checks.prevotes[0]
    assert abs(t - 2.0) < 0.001 and (node, term) == (1, 7) and checks.elections == []


def node(applied, hash_, digest=7, log_idx=None):
    return {"applied": applied, "term": 3, "keys": 10, "digest": digest, "hash": hash_,
            "log_idx": applied if log_idx is None else log_idx}

def test_all_five_identical_is_agree():
    assert checks.judge([node(90, 5)] * 5, []) == "AGREE"

def test_a_missing_reply_is_inconclusive():
    assert checks.judge([node(90, 5)] * 4 + [None], []) == "INCONCLUSIVE"

def test_same_index_different_hash_is_diverged():
    assert checks.judge([node(90, 5)] * 4 + [node(90, 6)], []) == "DIVERGED"

def test_same_index_different_db_is_diverged():
    assert checks.judge([node(90, 5)] * 4 + [node(90, 5, digest=8)], []) == "DIVERGED"

def test_a_node_that_is_only_behind_is_lagging():
    assert checks.judge([node(90, 5)] * 4 + [node(70, 2)], []) == "LAGGING"

def test_hash_conflict_seen_during_the_run_is_diverged_even_if_the_end_looks_equal():
    assert checks.judge([node(90, 5)] * 5, [500]) == "DIVERGED"

def test_an_uncommitted_tail_is_lagging_not_agree():
    assert checks.judge([node(90, 5)] * 4 + [node(90, 5, log_idx=93)], []) == "LAGGING"


def test_last_acked_value_is_ok():
    assert checks.judge_key("7", acked=[3, 7], maybe=set()) == "ok"

def test_older_acked_value_means_the_newer_ack_was_lost():
    assert checks.judge_key("3", acked=[3, 7], maybe=set()) == "lost"

def test_missing_key_that_was_acked_is_lost():
    assert checks.judge_key(None, acked=[3], maybe=set()) == "lost"

def test_missing_key_that_was_never_acked_is_ok():
    assert checks.judge_key(None, acked=[], maybe={4}) == "ok"

def test_a_write_that_timed_out_may_have_landed():
    assert checks.judge_key("9", acked=[3, 7], maybe={5, 9}) == "ok"

def test_a_value_nobody_could_have_written_is_a_phantom():
    assert checks.judge_key("8", acked=[3, 7], maybe={5}) == "phantom"

def test_garbage_value_is_a_phantom():
    assert checks.judge_key("v12x", acked=[3], maybe=set()) == "phantom"


def test_percentile_is_nearest_rank():
    ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    assert checks.pct(ten, 0.50) == 5
    assert checks.pct(ten, 0.99) == 10
    assert checks.pct([], 0.5) is None


def test_healthy_node_is_told_nothing_special():
    assert chaos.wanted(0, cuts={}, gray={}, disks={}, hard=True) == ("all", {}, 0)

def test_firewall_cut_removes_the_peer_from_the_allow_list():
    cuts = {1: {link(0, 1)}, 2: {link(0, 3)}}
    assert chaos.wanted(0, cuts, {}, {}, hard=True) == ("24", {}, 0)
    assert chaos.wanted(4, cuts, {}, {}, hard=True) == ("all", {}, 0)

def test_node_cut_from_everyone_is_told_none():
    cuts = {1: {link(2, 0), link(2, 1), link(2, 3), link(2, 4)}}
    assert chaos.wanted(2, cuts, {}, {}, hard=True) == ("none", {}, 0)

def test_soft_cut_keeps_the_firewall_open_and_drops_every_msg_instead():
    cuts = {1: {link(0, 1)}}
    assert chaos.wanted(0, cuts, {}, {}, hard=False) == ("all", {1: (0, 0, 100)}, 0)
    assert chaos.wanted(1, cuts, {}, {}, hard=False) == ("all", {0: (0, 0, 100)}, 0)

def test_gray_link_only_touches_the_sending_side():
    gray = {5: {(0, 1): (120, 30, 0)}}
    assert chaos.wanted(0, {}, gray, {}, hard=True) == ("all", {1: (120, 30, 0)}, 0)
    assert chaos.wanted(1, {}, gray, {}, hard=True) == ("all", {}, 0)

def test_overlapping_faults_keep_the_worst_of_each_knob():
    gray = {5: {(0, 1): (120, 30, 0)}, 6: {(0, 1): (40, 0, 25)}}
    disks = {7: {0: 20}, 8: {0: 90}}
    assert chaos.wanted(0, {}, gray, disks, hard=True) == ("all", {1: (120, 30, 25)}, 90)


def test_two_triangles_that_share_one_node_are_viable():
    kept = set(chaos.ALL_LINKS) - chaos.split([0, 1], [3, 4])
    assert kept == {link(0, 1), link(0, 2), link(1, 2), link(2, 3), link(2, 4), link(3, 4)}
    assert checks.viable({0, 1, 2, 3, 4}, kept) is True

def test_star_cuts_every_link_that_misses_the_hub():
    cut = chaos.star(2)
    assert len(cut) == 6
    assert link(2, 0) not in cut and link(0, 1) in cut and link(3, 4) in cut

def test_line_keeps_only_neighbours():
    cut = chaos.line([3, 0, 4, 1, 2])
    kept = set(chaos.ALL_LINKS) - cut
    assert kept == {link(3, 0), link(0, 4), link(4, 1), link(1, 2)}

def test_split_cuts_exactly_the_links_that_cross():
    cut = chaos.split([0, 1], [2, 3, 4])
    assert len(cut) == 6
    assert link(0, 1) not in cut and link(2, 4) not in cut and link(1, 3) in cut

def test_island_cuts_all_four_links_of_one_node():
    assert chaos.island(3) == {link(3, 0), link(3, 1), link(3, 2), link(3, 4)}

def test_lottery_at_zero_and_one():
    rng = random.Random(1)
    assert chaos.lottery(rng, 0.0) == set()
    assert chaos.lottery(rng, 1.0) == set(chaos.ALL_LINKS)

def test_lottery_cuts_about_p_of_the_links():
    rng = random.Random(7)
    cut = sum(len(chaos.lottery(rng, 0.3)) for _ in range(2000))
    assert 0.27 < cut / 20000 < 0.33



def note(node, kind, text, seconds_in):
    return {"node": node, "type": kind, "wall_us": (checks.t0 + seconds_in) * 1e6, "msg": text}

def test_a_change_note_keeps_its_cause_and_who_sent_it():
    checks.begin_run()
    checks.on_node_msg(note(1, "change", "5 6 2 0 -1 aeres 3", 4.0))
    t, node, old_term, new_term, old_role, new_role, leader, cause, sender = checks.raw["changes"][0]
    assert abs(t - 4.0) < 0.001 and (node, old_term, new_term, old_role, new_role, leader, cause, sender) == (1, 5, 6, 2, 0, -1, "aeres", 3)

def test_a_change_note_moves_the_timeline_at_its_exact_time():
    checks.begin_run()
    checks.on_node_msg(note(1, "change", "5 6 2 0 -1 aeres 3", 4.0))
    assert checks.events[-1][1:4] == [1, "follower", 6] and abs(checks.events[-1][0] - 4.0) < 0.001

def test_once_a_node_sends_change_notes_its_stat_lines_no_longer_move_the_timeline():
    checks.begin_run()
    checks.on_node_msg(note(1, "change", "5 6 0 2 1 won 1", 4.0))
    checks.on_node_msg(stat(1, role=0, seconds_in=4.1))
    assert [event[2] for event in checks.events] == ["leader"]

def test_stat_keeps_messages_heard_from_each_peer_and_the_leaders_match_index():
    checks.begin_run()
    line = "5 2 1 10 10 10 0 99 31 0 0 0 0 0 " + "7 0 9 9 9 " + "10 0 8 10 3"
    checks.on_node_msg({"node": 1, "type": "stat", "wall_us": (checks.t0 + 2.0) * 1e6, "msg": line})
    row = checks.raw["stats"][0]
    assert row[1] == 1 and row[-10:-5] == [7, 0, 9, 9, 9] and row[-5:] == [10, 0, 8, 10, 3]

def test_an_old_stat_line_without_the_new_fields_still_parses():
    checks.begin_run()
    checks.on_node_msg(stat(2, role=2, seconds_in=1.0))
    assert checks.raw["stats"][0][-10:] == [None] * 10

def test_a_refused_vote_keeps_its_reason():
    checks.begin_run()
    checks.on_node_msg(note(3, "vote_in", "1 9 9 0 log_behind 50 4 40 3 -1", 2.0))
    t, node, candidate, cand_term, term_after, granted, reason = checks.raw["votes_in"][0][:7]
    assert (node, candidate, cand_term, term_after, granted, reason) == (3, 1, 9, 9, 0, "log_behind")

def test_every_ack_remembers_the_node_that_acked_it():
    checks.begin_run()
    checks.wrote("c1k5", 7, "ok", checks.t0 + 1.0, checks.t0 + 1.002, 2)
    checks.probed("s4k3", 9, "ok", checks.t0 + 1.01, checks.t0 + 1.012, 4)
    assert list(checks.ack_nodes) == [2, 4] and len(checks.acks) == 2

def test_a_server_record_is_joined_to_its_client_write_by_key_and_seq():
    checks.begin_run()
    checks.wrote("c1k5", 7, "ok", checks.t0 + 1.0, checks.t0 + 1.004, 2)
    t_us = int((checks.t0 + 1.001) * 1e6)
    checks.on_node_msg(note(2, "writes", f"c1k5 7 0 {t_us} 120 30 2900 15 2 1", 1.1))
    w = checks.write_log
    assert w.server_end[0] == 0 and abs(w.lock_ms[0] - 0.12) < 1e-6 and abs(w.commit_ms[0] - 2.9) < 1e-6 and w.sent_now[0] == 2

def test_a_server_record_that_lands_before_the_client_gives_up_is_still_joined():
    checks.begin_run()
    t_us = int((checks.t0 + 1.001) * 1e6)
    checks.on_node_msg(note(2, "writes", f"c1k5 7 4 {t_us} 100 30 2000000 15 0 1", 3.1))
    checks.wrote("c1k5", 7, "timeout", checks.t0 + 1.0, checks.t0 + 2.0, 2)
    assert checks.write_log.server_end[0] == 4

def test_a_write_with_no_server_record_says_so():
    checks.begin_run()
    checks.wrote("c1k5", 7, "timeout", checks.t0 + 1.0, checks.t0 + 2.0, 2)
    assert checks.write_log.server_end[0] == -1

def test_fault_notes_become_applied_commands_with_the_nodes_own_time():
    checks.begin_run()
    checks.on_node_msg(note(3, "fault", "link 1 0 0 100", 5.0))
    checks.on_node_msg(note(3, "cut", "", 6.0))
    checks.on_node_msg(note(3, "booted", "7 100 12", 9.0))
    assert [(round(t, 3), node, text) for t, node, text in checks.raw["applied"]] == [(5.0, 3, "link 1 0 0 100"), (6.0, 3, "dead"), (9.0, 3, "alive 12")]

def test_wire_and_snapshot_notes_are_kept():
    checks.begin_run()
    checks.on_node_msg(note(0, "wire", "3 0", 1.0))
    checks.on_node_msg(note(0, "snap_read", "3 52000 4100", 1.5))
    checks.on_node_msg(note(3, "snap_installed", "900 31000 52000", 2.0))
    assert checks.raw["wires"][0][1:] == [0, 3, 0]
    assert checks.raw["snaps"][0][1:4] == ["read", 0, 3] and checks.raw["snaps"][1][1:4] == ["installed", 3, 900]


def plan_names(seed):
    return [(round(at, 6), fault.__name__, sub_seed) for at, fault, sub_seed in chaos.plan_faults(random.Random(seed), 300, 3.0)]

def test_the_same_seed_plans_the_same_faults():
    assert plan_names(11) == plan_names(11) and len(plan_names(11)) > 40

def test_a_different_seed_plans_different_faults():
    assert plan_names(11) != plan_names(12)

def test_no_fault_is_planned_in_the_last_second():
    assert all(at <= 299 for at, name, sub_seed in plan_names(5))

def test_picking_a_victim_draws_the_same_numbers_with_or_without_a_leader():
    checks.begin_run()
    with_leader, without = random.Random(3), random.Random(3)
    checks.stats[2] = {"role": checks.LEADER, "term": 4, "at": time.time()}
    checks.up[2] = True
    chaos.victim(with_leader)
    checks.stats.clear()
    chaos.victim(without)
    assert with_leader.random() == without.random()


class FakeRun:
    """a tiny run built by hand: node0 leads term 5 from t=0.5 and the others follow it"""

    def __init__(self, end=30.0):
        self.raw = {name: [] for name in explain.RAW_KEYS}
        self.raw["window"] = [1.0, end, end]
        for node in range(5):
            if node == 0: self.change(0.5, 0, 4, 5, 1, 2, 0, "won", 0)
            else: self.change(0.5, node, 4, 5, 0, 0, 0, "ae", 0)

    def acks(self, node, t0, t1, every=0.01):
        t = t0
        while t <= t1 + 1e-9:
            self.raw["acks"].append(round(t, 4))
            self.raw["ack_nodes"].append(node)
            t += every

    def change(self, t, node, old_term, new_term, old_role, new_role, leader, cause, sender):
        self.raw["changes"].append([t, node, old_term, new_term, old_role, new_role, leader, cause, sender])

    def elect(self, t, node, term, old_term=None, old_role=0):
        self.raw["elections"].append([t, node, term])
        self.change(t, node, term - 1 if old_term is None else old_term, term, old_role, 1, -1, "timeout", node)

    def win(self, t, node, term, ready_after=0.002):
        self.change(t, node, term, term, 1, 2, node, "won", node)
        self.raw["noops"].append([t, node, term, 1000])
        self.raw["ready"].append([t + ready_after, node, term, 1000])

    def follow(self, t, node, term, leader, old_term=None, old_role=0, cause="ae", sender=None):
        self.change(t, node, term if old_term is None else old_term, term, old_role, 0, leader, cause, leader if sender is None else sender)

    def applied(self, t, node, text):
        self.raw["applied"].append([t, node, text])

    def result(self):
        order = sorted(range(len(self.raw["acks"])), key=lambda i: self.raw["acks"][i])
        self.raw["acks"] = [self.raw["acks"][i] for i in order]
        self.raw["ack_nodes"] = [self.raw["ack_nodes"][i] for i in order]
        self.raw["window"] = [1.0, self.raw["acks"][-1], self.raw["acks"][-1]]
        return explain.explain(self.raw)


def near(a, b, tol=0.002):
    return abs(a - b) <= tol

def test_a_link_setting_applied_while_a_node_restarts_survives_its_booted_note():
    run = FakeRun()
    run.applied(5.0, 2, "dead")
    run.applied(6.0, 2, "link 0 0 0 24")
    run.applied(6.03, 2, "alive 5")
    model = explain.Model(run.raw)
    assert model.knobs[2][0].at(7.0) == (0, 0, 24)

def test_a_crash_clears_the_link_settings_the_dead_process_had():
    run = FakeRun()
    run.applied(4.0, 2, "link 0 0 0 24")
    run.applied(5.0, 2, "dead")
    run.applied(6.03, 2, "alive 5")
    assert explain.Model(run.raw).knobs[2][0].at(7.0) == (0, 0, 0)

def test_explain_crashing_on_odd_data_keeps_the_run_and_records_the_error():
    summary = {"metrics": {"healthy_per_sec": 100.0, "oos": 1.5}}
    explain.add_to(summary, {"window": [1.0, 2.0, 2.0], "changes": [[0.5, 0]]}, None)
    assert "explain" not in summary
    assert "ValueError" in summary["explain_error"]
    assert summary["metrics"] == {"healthy_per_sec": 100.0, "oos": 1.5}


def test_explain_add_to_puts_the_result_and_its_headline_in_the_summary():
    run = FakeRun()
    run.acks(0, 1.0, 5.0)
    run.result()
    summary = {"metrics": {"healthy_per_sec": 100.0}}
    explain.add_to(summary, run.raw, None)
    assert "explain_error" not in summary
    assert summary["explain"]["oos"] == explain.explain(run.raw)["oos"]
    assert all(key in summary["metrics"] for key in ("availability", "oos", "no_leader", "outages", "longest_outage", "elections_necessary"))
    assert "oos_no_majority" not in summary["metrics"]


def test_explain_a_leader_crash_is_noticing_then_electing_then_the_first_write():
    run = FakeRun()
    run.acks(0, 1.0, 10.0)
    run.applied(10.0, 0, "dead")
    run.elect(10.2, 1, 6)
    for node in (2, 3, 4): run.follow(10.201, node, 6, -1, old_term=5, cause="vreq", sender=1)
    run.win(10.25, 1, 6)
    for node in (2, 3, 4): run.follow(10.251, node, 6, 1)
    run.acks(1, 10.26, 20.0)
    result = run.result()
    by = result["by_cause"]
    assert near(by["noticing"], 0.2) and near(by["electing"], 0.05) and near(by["first_write"], 0.01), by
    assert near(sum(by.values()), result["oos"], 1e-9) and near(result["oos"], 0.26)
    assert [e[3] for e in result["elections"]["list"]] == ["necessary"]

def test_explain_splits_a_lost_leader_into_detection_then_election_delay_then_the_election():
    run = FakeRun()
    run.acks(0, 1.0, 10.0)
    run.applied(9.95, 4, "connect none")
    run.applied(10.0, 0, "dead")
    run.elect(10.1, 4, 6)
    run.elect(10.3, 1, 6)
    for node in (2, 3): run.follow(10.301, node, 6, -1, old_term=5, cause="vreq", sender=1)
    run.win(10.35, 1, 6)
    for node in (2, 3): run.follow(10.351, node, 6, 1)
    run.acks(1, 10.36, 20.0)
    result = run.result()
    by = result["by_cause"]
    assert near(by["noticing"], 0.1) and near(by["election_delay"], 0.2) and near(by["electing"], 0.05), by
    assert result["failover"]["detect_ms"] == 100 and result["failover"]["delay_ms"] == 200 and result["failover"]["election_ms"] == 51

def test_explain_a_follower_cut_from_the_leader_removes_a_working_leader():
    run = FakeRun()
    run.applied(10.0, 0, "link 1 0 0 100")
    run.applied(10.0, 1, "link 0 0 0 100")
    run.acks(0, 1.0, 10.25)
    run.elect(10.2, 1, 6)
    for node in (2, 3, 4): run.follow(10.201, node, 6, -1, old_term=5, cause="vreq", sender=1)
    run.change(10.25, 0, 5, 6, 2, 0, -1, "aeres", 2)
    run.win(10.21, 1, 6)
    for node in (2, 3, 4): run.follow(10.211, node, 6, 1)
    run.follow(10.4, 0, 6, 1, cause="ae")
    run.acks(1, 10.45, 20.0)
    result = run.result()
    assert result["by_cause"]["removed_leader"] > 0 and near(result["by_cause"]["removed_leader"], result["oos"], 1e-9)
    assert [e[3] for e in result["elections"]["list"]] == ["removed_leader"]

def test_explain_stops_blaming_the_removal_once_the_removed_leader_could_not_have_served_anyway():
    run = FakeRun()
    run.applied(10.0, 0, "link 1 0 0 100")
    run.applied(10.0, 1, "link 0 0 0 100")
    run.acks(0, 1.0, 10.25)
    run.elect(10.2, 1, 6)
    for node in (2, 3, 4): run.follow(10.201, node, 6, -1, old_term=5, cause="vreq", sender=1)
    run.change(10.25, 0, 5, 6, 2, 0, -1, "aeres", 2)
    run.applied(10.35, 0, "dead")
    run.elect(10.5, 2, 7)
    run.win(10.55, 2, 7)
    for node in (1, 3, 4): run.follow(10.551, node, 7, 2, old_term=6)
    run.acks(2, 10.6, 20.0)
    result = run.result()
    by = result["by_cause"]
    assert near(by["removed_leader"], 0.1), by
    assert near(by["electing"], 0.2) and near(by["removed_leader"] + by["electing"] + by["retrying"] + by["first_write"], result["oos"], 1e-9), by

def test_explain_a_deaf_leader_with_loyal_followers_is_leader_cant_hear():
    run = FakeRun()
    run.acks(0, 1.0, 10.0)
    for node in (1, 2, 3, 4): run.applied(10.0, node, "link 0 0 0 100")
    for node in (1, 2, 3, 4): run.applied(15.0, node, "link 0 0 0 0")
    run.acks(0, 15.01, 20.0)
    result = run.result()
    assert near(result["by_cause"]["cant_hear"], result["oos"], 1e-9) and near(result["oos"], 5.01)

def test_explain_a_majority_crash_is_not_downtime_and_its_elections_are_hopeless():
    run = FakeRun()
    run.acks(0, 1.0, 10.0)
    for node in (2, 3, 4): run.applied(10.0, node, "dead")
    run.elect(10.3, 1, 6)
    for node in (2, 3, 4): run.applied(14.0, node, "alive 5")
    for node in (2, 3, 4): run.follow(14.0, node, 5, 0)
    run.acks(0, 14.2, 20.0)
    result = run.result()
    assert explain.no_leader_spans(explain.Model(run.raw), run.raw["window"]) == [(10.0, 14.0)]
    assert near(result["no_leader"], 4.0) and near(result["oos"], 0.2) and "no_majority" not in result["by_cause"]
    assert near(result["availability"], 1 - 0.2 / 15.0, 1e-4)
    assert "hopeless" in [e[3] for e in result["elections"]["list"]]

def test_explain_a_majority_that_can_only_send_one_way_leaves_no_leader_possible():
    run = FakeRun()
    run.acks(0, 1.0, 10.0)
    for node in (2, 3, 4): run.applied(10.0, node, "link all 0 0 100")
    for node in (2, 3, 4): run.applied(13.0, node, "link all 0 0 0")
    run.acks(0, 13.05, 20.0)
    result = run.result()
    assert explain.no_leader_spans(explain.Model(run.raw), run.raw["window"]) == [(10.0, 13.0)]
    assert result["oos"] == 0

def test_explain_a_window_where_no_leader_was_ever_possible_has_no_availability():
    run = FakeRun()
    for node in (2, 3, 4): run.applied(0.5, node, "dead")
    run.raw["window"] = [1.0, 5.0, 5.0]
    result = explain.explain(run.raw)
    assert near(result["no_leader"], 4.0) and result["oos"] == 0 and result["availability"] is None

def test_explain_a_split_vote_makes_retries_and_extra_election_rounds():
    run = FakeRun()
    run.acks(0, 1.0, 10.0)
    run.applied(10.0, 0, "dead")
    run.elect(10.2, 1, 6)
    run.elect(10.201, 2, 6)
    run.elect(10.45, 1, 7, old_term=6, old_role=1)
    run.win(10.5, 1, 7)
    for node in (2, 3, 4): run.follow(10.501, node, 7, 1, old_term=6, old_role=1 if node == 2 else 0)
    run.acks(1, 10.52, 20.0)
    result = run.result()
    classes = [e[3] for e in sorted(result["elections"]["list"])]
    assert classes == ["necessary", "retry", "retry"], classes
    by = result["by_cause"]
    assert near(by["electing"], 0.25) and near(by["retrying"], 0.05), by

def test_explain_an_isolated_follower_calling_elections_nobody_hears_is_harmless():
    run = FakeRun()
    run.applied(10.0, 4, "connect none")
    run.elect(10.3, 4, 6)
    run.acks(0, 1.0, 20.0)
    result = run.result()
    assert [e[3] for e in result["elections"]["list"]] == ["harmless"] and result["oos"] == 0

def test_explain_a_stale_term_from_an_old_isolated_election_is_blamed_on_that_election():
    run = FakeRun()
    run.applied(10.0, 4, "connect none")
    run.elect(10.5, 4, 6)
    run.elect(10.8, 4, 7, old_role=1)
    run.applied(12.0, 4, "connect all")
    run.acks(0, 1.0, 12.05)
    run.change(12.05, 0, 5, 7, 2, 0, -1, "aeres", 4)
    for node in (1, 2, 3): run.follow(12.06, node, 7, -1, old_term=5, cause="vreq", sender=4)
    run.elect(12.25, 2, 8)
    run.win(12.3, 2, 8)
    run.acks(2, 12.35, 20.0)
    result = run.result()
    by_term = {e[2]: e[3] for e in result["elections"]["list"]}
    assert by_term[6] == "harmless" and by_term[7] == "removed_leader", by_term
    assert near(result["by_cause"]["removed_leader"], result["oos"], 1e-9)

def test_explain_a_leader_waiting_on_a_snapshot_is_catching_up():
    run = FakeRun()
    run.acks(0, 1.0, 10.0)
    for node in (1, 2, 3): run.applied(10.0, node, "dead")
    for node in (1, 2, 3): run.applied(13.0, node, "alive 5")
    for node in (1, 2, 3): run.follow(13.0, node, 5, 0)
    run.raw["snaps"].append([13.01, "sent", 0, 1, 0, 0])
    run.raw["stats"].append([13.1, 0, 5, 2, 0, 5000, 5100, 30] + [0, 50, 50, 50, 50] + [5100, 0, 0, 0, 5100])
    run.raw["snaps"].append([13.6, "installed", 1, 5000, 400000, 90000])
    run.acks(0, 13.7, 20.0)
    result = run.result()
    by = result["by_cause"]
    assert near(result["no_leader"], 3.0) and near(by["catching_up"], 0.7), by
    assert any(seg[2] == "catching_up" and seg[3] == "snapshot" for seg in result["segments"])

def test_explain_time_the_test_itself_was_frozen_is_its_own_cause():
    run = FakeRun()
    run.acks(0, 1.0, 10.0)
    run.raw["stalls"].append([10.0, 10.3])
    run.acks(0, 10.3, 20.0)
    result = run.result()
    assert near(result["by_cause"]["test_stalled"], 0.3)

def test_explain_every_outage_second_lands_in_exactly_one_cause():
    run = FakeRun()
    run.acks(0, 1.0, 10.0)
    run.applied(10.0, 0, "dead")
    run.raw["stalls"].append([10.05, 10.1])
    run.elect(10.2, 1, 6)
    run.win(10.25, 1, 6)
    run.acks(1, 10.6, 12.0)
    for node in (2, 3, 4): run.applied(12.0, node, "dead")
    run.acks(1, 19.0, 20.0)
    result = run.result()
    assert near(sum(result["by_cause"].values()), result["oos"], 1e-9)
    assert all(a[1] <= b[0] + 1e-9 for a, b in zip(result["segments"], result["segments"][1:]))


def write_log_with(rows):
    log = checks.WriteLog()
    for kind, key, seq, outcome, began, ended, node, server in rows:
        log.add_client(kind, key, seq, outcome, began, ended, node)
        if server: log.add_server(key, seq, server)
    return log

def steady_run():
    run = FakeRun()
    run.acks(0, 1.0, 20.0)
    run.raw["window"] = [1.0, 20.0, 20.0]
    return run

def failed_reasons(log, run, healthy=100.0):
    result = explain.explain_writes(log, explain.Model(run.raw), [], run.raw["window"], healthy, 0.0)
    return {(row["outcome"], row["reason"]): row["count"] for row in result["failed"]["rows"]}

def test_a_timeout_sent_to_a_dead_node_is_blamed_on_the_node_being_down():
    run = steady_run()
    run.applied(5.0, 3, "dead")
    log = write_log_with([(0, "c1k1", 4, "timeout", 6.0, 7.0, 3, None)])
    assert failed_reasons(log, run) == {("timeout", "node was down or frozen"): 1}

def test_a_node_that_crashed_after_the_write_was_sent_is_named_as_the_reason():
    run = steady_run()
    run.applied(6.5, 3, "dead")
    log = write_log_with([(0, "c1k1", 4, "timeout", 6.0, 6.5, 3, None)])
    assert failed_reasons(log, run) == {("timeout", "node crashed after client sent the write"): 1}

def test_a_timeout_the_leader_committed_later_is_too_slow_not_lost():
    run = steady_run()
    log = write_log_with([(0, "c1k1", 4, "timeout", 6.0, 7.0, 0, (0, 6.001, 0.1, 0.2, 1400.0, 0.1, 2))])
    assert failed_reasons(log, run) == {("timeout", "committed, but the client hung up before the ACK"): 1}

def test_idk_who_leader_is_from_a_follower_says_so():
    run = steady_run()
    log = write_log_with([(0, "c1k1", 4, "no_leader", 6.0, 6.001, 2, (checks.W_NO_LEADER, 6.0005, 0.01, 0, 0, 0.02, 0))])
    assert failed_reasons(log, run) == {("no_leader", "a follower that knew no leader"): 1}

def test_scout_failures_are_not_counted_as_failed_writes():
    run = steady_run()
    log = write_log_with([(1, "s1k1", 4, "no_leader", 6.0, 6.001, 2, (checks.W_NO_LEADER, 6.0005, 0.01, 0, 0, 0.02, 0))])
    assert failed_reasons(log, run) == {}

def test_ack_rate_counts_each_answer_to_client_writes_sent_in_the_window():
    server = lambda end: (end, 4.5, 0, 0, 0, 0, 0)
    log = write_log_with([(0, "c1k1", 1, "ok", 2.0, 2.004, 0, None), (0, "c1k2", 2, "ok", 3.0, 3.01, 0, None),
                          (0, "c1k3", 3, "unknown", 4.0, 4.001, 1, None), (0, "c1k4", 4, "redirect", 5.0, 5.001, 2, None),
                          (0, "c1k5", 5, "timeout", 6.0, 7.0, 3, None), (1, "s1k1", 6, "ok", 2.5, 2.501, 0, None),
                          (0, "c1k6", 7, "ok", 0.5, 0.502, 0, None), (0, "c1k7", 8, "ok", 9.5, 9.502, 0, None),
                          (0, "c1k8", 9, "no_leader", 4.5, 4.501, 1, server(checks.W_NO_LEADER)),
                          (0, "c1k9", 10, "failed", 4.6, 4.601, 1, server(checks.W_LOST_BEFORE)),
                          (0, "c1k10", 11, "failed", 4.7, 5.2, 1, server(checks.W_OVERWRITTEN))])
    sent, lat = checks.client_writes(log, 1.0, 9.0)
    assert sent == {"ok": 2, "redirect": 1, "no_leader": 1, "timeout": 1, "failed": 2, "unknown": 1, "turned_away": 3}
    assert len(lat) == 2 and near(lat[0], 4.0, 1e-6) and near(lat[1], 10.0, 1e-6)

def test_only_no_answer_or_idk_if_it_went_through_may_still_land():
    checks.begin_run()
    for seq, answer in enumerate(["ok", "redirect", "no_leader", "failed", "unknown", "timeout"]):
        checks.wrote("c1k1", seq, answer, checks.t0 + 1.0, checks.t0 + 1.01, 0)
    assert checks.maybe["c1k1"] == {4, 5} and checks.refused["c1k1"] == {1, 2, 3}

def test_a_refused_write_that_landed_is_a_broken_promise():
    assert checks.judge_key("6", acked=[3], maybe=set(), refused={6}) == "broken promise"
    assert checks.judge_key("3", acked=[3], maybe=set(), refused={6}) == "ok"

def fate_note(key, seq, idx, term, committed_term, term_then, node=2, seconds_in=9.0):
    return note(node, "fate", f"{key} {seq} {idx} {term} {committed_term} {term_then}", seconds_in)

def idk_record(seq, end=checks.W_STEPPED_DOWN, seconds_in=1.001):
    t_us = int((checks.t0 + seconds_in) * 1e6)
    return note(2, "writes", f"c1k5 {seq} {end} {t_us} 100 30 2000000 15 2 1", seconds_in + 0.1)

def test_a_fate_note_is_joined_to_the_idk_write_it_is_about():
    checks.begin_run()
    checks.wrote("c1k5", 7, "unknown", checks.t0 + 1.0, checks.t0 + 3.0, 2)
    checks.on_node_msg(idk_record(7))
    checks.on_node_msg(fate_note("c1k5", 7, 50, 4, 4, 6))
    assert checks.write_log.fate[0] == checks.FATE_LATER_LEADER
    assert checks.write_log.fate_entry == {0: (50, 4, 6)}
    assert checks.raw["fates"][0][1:] == [2, 50, 4, 4, 6]

def test_a_later_leader_fate_that_beats_the_writes_own_record_keeps_its_log_position():
    checks.begin_run()
    checks.on_node_msg(fate_note("c1k5", 7, 50, 4, 4, 6))
    checks.on_node_msg(idk_record(7, checks.W_COMMIT_TIMEOUT))
    checks.wrote("c1k5", 7, "unknown", checks.t0 + 1.0, checks.t0 + 3.0, 2)
    assert checks.write_log.fate[0] == checks.FATE_LATER_LEADER and checks.write_log.fate_entry == {0: (50, 4, 6)}

def test_a_fate_note_that_beats_the_writes_own_record_is_still_joined():
    checks.begin_run()
    checks.on_node_msg(fate_note("c1k5", 7, 50, 4, 5, 5))
    checks.on_node_msg(idk_record(7))
    checks.wrote("c1k5", 7, "unknown", checks.t0 + 1.0, checks.t0 + 3.0, 2)
    checks.wrote("c1k5", 8, "unknown", checks.t0 + 3.1, checks.t0 + 5.0, 2)
    checks.on_node_msg(fate_note("c1k5", 8, 51, 4, 0, 5))
    checks.on_node_msg(idk_record(8, checks.W_COMMIT_TIMEOUT, 3.101))
    assert list(checks.write_log.fate) == [checks.FATE_OVERWRITTEN, checks.FATE_HIDDEN]

def test_a_write_committed_by_the_leader_that_took_it_is_told_apart_from_a_later_leader():
    checks.begin_run()
    checks.wrote("c1k5", 7, "unknown", checks.t0 + 1.0, checks.t0 + 3.0, 2)
    checks.on_node_msg(idk_record(7, checks.W_COMMIT_TIMEOUT))
    checks.on_node_msg(fate_note("c1k5", 7, 50, 4, 4, 4))
    assert checks.write_log.fate[0] == checks.FATE_SAME_LEADER

def test_the_table_counts_what_finally_happened_to_each_unacked_write():
    run = steady_run()
    server = lambda end: (end, 6.0, 0.1, 0.1, 2000.0, 0.1, 1)
    log = write_log_with([(0, "c1k1", 1, "unknown", 6.0, 8.0, 2, server(checks.W_STEPPED_DOWN)),
                          (0, "c1k2", 2, "unknown", 6.1, 8.1, 2, server(checks.W_STEPPED_DOWN)),
                          (0, "c1k3", 3, "unknown", 6.2, 8.2, 2, server(checks.W_COMMIT_TIMEOUT)),
                          (0, "c1k4", 4, "failed", 6.3, 6.9, 2, server(checks.W_OVERWRITTEN)),
                          (0, "c1k5", 5, "timeout", 6.4, 8.9, 2, server(checks.W_COMMITTED)),
                          (0, "c1k6", 6, "timeout", 6.5, 9.0, 3, None)])
    log.add_fate("c1k1", 1, checks.FATE_LATER_LEADER)
    log.add_fate("c1k2", 2, checks.FATE_OVERWRITTEN)
    result = explain.explain_writes(log, explain.Model(run.raw), [], run.raw["window"], 100.0, 0.0)
    rows = {(row["outcome"], row["reason"]): (row["count"], row["committed"], row["never"], row["unknown"], row["later_leader"])
            for row in result["failed"]["rows"]}
    assert rows == {
        ("unknown", 'leader stepped down while waiting for a majority and told client "IDK if your write went through" before the client hung up'): (2, 1, 1, 0, 1),
        ("unknown", 'leader couldn\'t reach quorum in 2 s and told client "IDK if your write went through" before the client hung up'): (1, 0, 0, 1, 0),
        ("failed", "a newer leader's entry committed at its index"): (1, 0, 1, 0, 0),
        ("timeout", "committed, but the client hung up before the ACK"): (1, 1, 0, 0, 0),
        ("timeout", "no record from the node"): (1, 0, 0, 1, 0),
    }
    assert result["failed"]["client_timeout_s"] == 2.5

def test_the_table_says_which_client_timeout_the_run_used():
    run = steady_run()
    run.raw["client_timeout"] = 1.0
    log = write_log_with([(0, "c1k1", 1, "timeout", 6.0, 7.0, 3, None)])
    assert explain.explain(run.raw, log, 100.0)["writes"]["failed"]["client_timeout_s"] == 1.0

def latency_log(slow_commit_ms=40.0, n=200, began=2.0):
    rows = []
    for i in range(n):
        commit = slow_commit_ms if i == n - 1 else 1.0
        total = (0.1 + 0.2 + commit + 0.1 + 0.6) / 1000
        rows.append((0, f"c1k{i}", i, "ok", began + i * 0.01, began + i * 0.01 + total, 0, (0, began + i * 0.01, 0.1, 0.2, commit, 0.1, 2)))
    return write_log_with(rows)

def test_the_slowest_writes_show_which_phase_made_them_slow():
    run = steady_run()
    result = explain.explain_writes(latency_log(), explain.Model(run.raw), [], run.raw["window"], 100.0, 0.0)
    bands = {band["name"]: band for band in result["latency"]["bands"]}
    assert near(bands["p50"]["phases"]["replication"], 1.0, 0.01) and near(bands["p50"]["phases"]["outside"], 0.6, 0.01)
    assert near(bands["max"]["phases"]["replication"], 40.0, 0.01)
    assert result["latency"]["slowest"]["dominant"] == {"replication": 2}

def test_the_slowest_tenth_of_a_percent_is_reported_on_its_own():
    run = steady_run()
    result = explain.explain_writes(latency_log(n=1000, began=2.0), explain.Model(run.raw), [], run.raw["window"], 100.0, 0.0)
    tenth = result["latency"]["slowest_tenth"]
    assert tenth["n"] == 1 and tenth["dominant"] == {"replication": 1} and near(tenth["threshold_ms"], 41.0, 0.01)

def test_slow_writes_during_a_lossy_link_are_tagged_with_it():
    run = steady_run()
    run.applied(2.95, 0, "link 2 0 0 30")
    result = explain.explain_writes(latency_log(n=100, began=2.0), explain.Model(run.raw), [], run.raw["window"], 100.0, 0.0)
    during = {row["tag"]: row for row in result["latency"]["slowest"]["during"]}
    assert during["lossy link"]["slow"] == 1.0

def test_lost_throughput_splits_into_outage_time_and_slow_time():
    run = steady_run()
    log = latency_log(n=10)
    result = explain.explain_writes(log, explain.Model(run.raw), [[5.0, 6.0, "noticing", ""]], [1.0, 11.0, 11.0], 100.0, 1.0)
    t = result["throughput"]
    assert t["expected"] == 1000 and t["acked"] == 10 and t["lost_in_outages"] == 100 and t["lost_while_serving"] == 890
    assert t["by_cause"]["noticing"] == 100

def test_a_failed_write_sent_while_no_leader_was_possible_says_so():
    run = steady_run()
    log = write_log_with([(0, "c1k1", 4, "timeout", 6.0, 7.0, 0, None)])
    result = explain.explain_writes(log, explain.Model(run.raw), [], run.raw["window"], 100.0, 0.0, [(5.0, 8.0)])
    assert result["failed"]["rows"][0]["during"] == {"no leader possible": 1}

def test_lost_throughput_only_expects_writes_while_a_leader_was_possible():
    run = steady_run()
    result = explain.explain_writes(latency_log(n=10), explain.Model(run.raw), [[5.0, 6.0, "noticing", ""]],
                                    [1.0, 11.0, 11.0], 100.0, 1.0, [(8.0, 10.0)])
    t = result["throughput"]
    assert t["seconds"] == 8.0 and t["expected"] == 800 and t["lost_in_outages"] == 100 and t["lost_while_serving"] == 690


def saved_run(seed, oos, label="baseline", writes_per_sec=1000.0, removed=0.0):
    return {"run": {"id": f"r{seed}{label}", "seed": seed, "label": label},
            "summary": {"passed": True, "metrics": {"oos": oos, "writes_per_sec": writes_per_sec, "p99": 7.0, "elections": 100,
                                                    "oos_removed_leader": removed}}}

def test_compare_pairs_runs_by_seed_and_skips_the_unmatched():
    before = [saved_run(1, 60.0), saved_run(2, 50.0), saved_run(3, 40.0)]
    after = [saved_run(2, 45.0, "prevote"), saved_run(1, 30.0, "prevote"), saved_run(9, 10.0, "prevote")]
    pairs, only_before, only_after = compare.pair(before, after)
    assert [seed for seed, b, a in pairs] == [1, 2] and only_before == [3] and only_after == [9]

def test_compare_reports_the_median_change_and_how_many_seeds_got_better():
    before = [saved_run(1, 60.0), saved_run(2, 50.0), saved_run(3, 40.0)]
    after = [saved_run(1, 30.0, "pv"), saved_run(2, 45.0, "pv"), saved_run(3, 41.0, "pv")]
    pairs, _, _ = compare.pair(before, after)
    row = compare.change(pairs, "oos", lower_is_better=True)
    assert row["median"] == -5.0 and row["better"] == 2 and row["of"] == 3

def test_compare_splits_one_folder_by_label():
    runs = [saved_run(1, 60.0), saved_run(1, 30.0, "pv"), saved_run(2, 50.0), saved_run(2, 45.0, "pv")]
    groups = compare.by_label(runs)
    assert sorted(groups) == ["baseline", "pv"] and len(groups["pv"]) == 2

def test_compare_counts_print_as_whole_numbers():
    assert compare.fmt(25.0, count=True) == "25" and compare.fmt(1234.0, count=True) == "1,234"
    assert compare.fmt(0.54) == "0.54" and compare.fmt(429.0) == "429"

def test_compare_luck_is_how_often_coin_flips_look_at_least_this_good():
    assert compare.luck(better=2, worse=0) == 0.25
    assert compare.luck(better=5, worse=0) == 1 / 32
    assert compare.luck(better=4, worse=1) == 6 / 32
    assert compare.luck(better=1, worse=1) == 0.75
    assert compare.luck(better=0, worse=0) is None

def test_compare_ties_count_as_neither_better_nor_worse():
    before = [saved_run(1, 60.0), saved_run(2, 50.0), saved_run(3, 40.0)]
    after = [saved_run(1, 60.0, "pv"), saved_run(2, 45.0, "pv"), saved_run(3, 41.0, "pv")]
    pairs, _, _ = compare.pair(before, after)
    row = compare.change(pairs, "oos", lower_is_better=True)
    assert row["better"] == 1 and row["worse"] == 1 and row["of"] == 3

def test_compare_shows_availability_and_downtime_but_not_no_majority():
    rows = {row[0]: row for row in compare.ROWS}
    assert rows["availability"][2] is False and rows["oos"][1] == "downtime (s)" and "oos_no_majority" not in rows


def lost_noop_raw(between_noop=48, between_log=None):
    """term 4: node0 leads and takes a write at index 50 that it can't commit. term 5: node2 wins, then is lost before
    its no-op commits. term 6: node1, which still had index 50, wins and commits it with its no-op"""
    raw = {name: [] for name in explain.RAW_KEYS}
    raw["window"] = [1.0, 20.0, 20.0]
    raw["leaders"] = [[1.0, 0, 4], [5.0, 2, 5], [7.0, 1, 6]]
    raw["noops"] = [[1.0, 0, 4, 10], [5.0, 2, 5, between_noop], [7.0, 1, 6, 51]]
    raw["ready"] = [[1.003, 0, 4, 10], [7.004, 1, 6, 51]]
    if between_log:
        raw["votes_in"] = [[4.99, 3, 2, 5, 5, 1, "ok", 40, 3] + list(between_log) + [2]]
    return raw

def test_an_entry_that_outlived_a_leader_with_a_shorter_log_lost_before_its_noop_was_rescued():
    assert explain.Leaders(lost_noop_raw(between_noop=48)).path(50, 4, 6) == ("rescued", [5])

def test_an_entry_that_outlived_a_leader_whose_log_ended_in_an_older_term_was_rescued():
    assert explain.Leaders(lost_noop_raw(between_noop=56, between_log=(55, 3))).path(50, 4, 6) == ("rescued", [5])

def test_an_entry_the_lost_leader_already_had_was_not_rescued_by_its_loss():
    assert explain.Leaders(lost_noop_raw(between_noop=52, between_log=(51, 4))).path(50, 4, 6) == ("had_it", [])

def test_a_lost_leader_with_no_vote_record_and_a_longer_log_is_unclear():
    assert explain.Leaders(lost_noop_raw(between_noop=52)).path(50, 4, 6) == ("unclear", [])

def test_an_entry_the_next_leader_committed_directly_had_no_leader_in_between():
    raw = lost_noop_raw()
    raw["leaders"], raw["noops"] = [raw["leaders"][0], raw["leaders"][2]], [raw["noops"][0], raw["noops"][2]]
    assert explain.Leaders(raw).path(50, 4, 6) == ("had_it", [])

def test_the_table_counts_rescued_writes_and_leaders_lost_before_their_noop():
    raw = lost_noop_raw()
    server = (checks.W_COMMIT_TIMEOUT, 3.0, 0.1, 0.1, 2000.0, 0.1, 1)
    log = write_log_with([(0, "c1k1", 1, "unknown", 3.0, 5.0, 0, server), (0, "c1k2", 2, "unknown", 3.1, 5.1, 0, server)])
    log.add_fate("c1k1", 1, checks.FATE_LATER_LEADER, (50, 4, 6))
    log.add_fate("c1k2", 2, checks.FATE_LATER_LEADER)
    result = explain.explain_writes(log, explain.Model(raw), [], raw["window"], 100.0, 0.0)
    assert result["failed"]["later_leader"] == {
        "had_it": 0, "rescued": 1, "unclear": 1, "total": 2,
        "leaders": {"won": 3, "lost_before_noop": 1, "rescuers": 1, "noop_p50_ms": 3.0, "noop_p99_ms": 4.0}}

def test_the_headline_keeps_rescued_writes_and_leaders_lost_before_their_noop():
    raw = lost_noop_raw()
    server = (checks.W_COMMIT_TIMEOUT, 3.0, 0.1, 0.1, 2000.0, 0.1, 1)
    log = write_log_with([(0, "c1k1", 1, "unknown", 3.0, 5.0, 0, server)])
    log.add_fate("c1k1", 1, checks.FATE_LATER_LEADER, (50, 4, 6))
    raw["acks"], raw["ack_nodes"] = [1.0, 20.0], [0, 1]
    out = explain.headline(explain.explain(raw, log, 100.0))
    assert out["idk_rescued"] == 1 and out["leaders_lost_before_noop"] == 1

if __name__ == "__main__":
    tests = [(name, fn) for name, fn in sorted(globals().items()) if name.startswith("test_")]
    failed = 0
    for name, fn in tests:
        try:
            fn()
        except Exception as e:
            failed += 1
            print(f"FAIL {name}: {type(e).__name__} {e}")
    print(f"{len(tests) - failed}/{len(tests)} passed")
    raise SystemExit(1 if failed else 0)
