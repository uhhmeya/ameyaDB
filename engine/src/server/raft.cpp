#include "../headers/globals.h"
#include "../headers/threads.h"
#include <cstring>
#include <cerrno>
#include <fstream>
#include <iostream>
#include <vector>
#include <unordered_set>
#include <unistd.h>
#include <fcntl.h>
#include <chrono>
#include <condition_variable>
#include <random>
# include <thread>
#include <algorithm>
#include <limits>
#include <map>

enum Raft_Role {
    FOLLOWER,
    CANDIDATE,
    LEADER
};

static const string RAFT_PATH = "../output/raft.txt";
static const string RAFT_TMP_PATH = "../output/raft.tmp";

static mutex ROCK;
static condition_variable committed;
static condition_variable appended;

static xnt curTerm;
static int votedFor;

static int leader;
static Raft_Role role;
static xnt commit_idx;
static xnt leaders_commit_idx;
static unordered_set<int> in_votes;
static vector<xnt> sent_len;
static vector<xnt> ack_len;
static vector<steady_clock::time_point> snap_sent;

static atomic<steady_clock::time_point> deadline{};

static xnt noop_idx = 0;
static bool ready_noted = true;
thread_local write_trace this_write;

// every client write this node put in its log as leader, by log index, until the commit index passes that index and
// shows what got committed there. onWrite answers from it; a write the client was told "IDK" about stays until then
struct taken_write {
    xnt term;
    string k, v;
    bool answered = false;   // the client was already told IDK_IF_WRITE_WENT_THROUGH
    bool decided = false;    // the commit index passed it
    xnt committed_term = 0;  // the term of the entry committed at its index. 0: a snapshot covered it, so nobody can tell
};
static map<xnt, taken_write> taken;

// what finally happened to a write the client was told "IDK" about: its index and term, the term of the entry that
// got committed there (its own: committed, another: overwritten, 0: unknown), and this node's term when it found out
static void note_fate(xnt idx, const taken_write &w) {
    note("fate", w.k + " " + w.v + " " + to_string(idx) + " " + to_string(w.term) + " " + to_string(w.committed_term)
                 + " " + to_string(curTerm));
}

// the commit index is about to move up to new_commit: see what got committed at each index this node took a client
// write at. call it before applying, while those entries are still in the log
static void decide_taken(xnt new_commit) {
    for (auto it = taken.upper_bound(commit_idx); it != taken.end() && it->first <= new_commit;) {
        taken_write &w = it->second;
        w.decided = true;
        w.committed_term = get_term(it->first);
        if (!w.answered) { ++it; continue; }
        note_fate(it->first, w);
        it = taken.erase(it);
    }
}

static bool prevote_on() { return get_flag("prevote", 0) == 1; }
static bool checkquorum_on() { return get_flag("checkquorum", 0) == 1; }

static int election_ms() { return get_flag("election_ms", 1000); }
static int heartbeat_ms() { return get_flag("heartbeat_ms", 100); }

static void must(bool ok, const string &what)
{
    if (!ok) {
        print("FATAL: " + what + ": " + string(strerror(errno)));
        abort();
    }
}

static string build_Vreq(xnt term, xnt log_idx, xnt last_log_term) {
    char buf[1 + sizeof(int) + 3 * sizeof(xnt)];
    buf[0] = VREQ;
    memcpy(&buf[1], &myNodeID, sizeof(myNodeID));

    memcpy(&buf[1 + sizeof(int)], &term, sizeof(term));

    memcpy(&buf[1 + sizeof(int) + sizeof(xnt)], &log_idx, sizeof(log_idx));

    memcpy(&buf[1 + sizeof(int) + 2 * sizeof(xnt)], &last_log_term, sizeof(last_log_term));
    return string(buf, sizeof(buf));
}

static string build_Vres(xnt term, bool yes_or_no) {
    char buf[1 + sizeof(int) + sizeof(xnt) + 1];
    buf[0] = VRES;
    memcpy(&buf[1], &myNodeID, sizeof(myNodeID));
    memcpy(&buf[1 + sizeof(int)], &term, sizeof(term));
    buf[1 + sizeof(int) + sizeof(xnt)] = yes_or_no ? 1 : 0;
    return string(buf, sizeof(buf));
}

static string build_AE(xnt term, xnt last_log_idx_in_old_batch, xnt last_log_term_in_old_batch,
    xnt leader_commit, const vector<entry> &suffix) {
    char buf[1 + sizeof(int) + 5 * sizeof(xnt)];
    xnt n = suffix.size();
    buf[0] = APPEND_ENTRIES;
    memcpy(&buf[1], &myNodeID, sizeof(myNodeID));
    memcpy(&buf[1 + sizeof(int)], &term, sizeof(term));
    memcpy(&buf[1 + sizeof(int) + sizeof(xnt)], &last_log_idx_in_old_batch, sizeof(last_log_idx_in_old_batch));
    memcpy(&buf[1 + sizeof(int) + 2 * sizeof(xnt)], &last_log_term_in_old_batch, sizeof(last_log_term_in_old_batch));
    memcpy(&buf[1 + sizeof(int) + 3 * sizeof(xnt)], &leader_commit, sizeof(leader_commit));
    memcpy(&buf[1 + sizeof(int) + 4 * sizeof(xnt)], &n, sizeof(n));

    string msg(buf, sizeof(buf));
    for (const entry &e : suffix) {
        xnt k_len = e.wr.k.size();
        xnt v_len = e.wr.v.size();
        msg.append(reinterpret_cast<const char *>(&k_len), sizeof(k_len));
        msg.append(e.wr.k);
        msg.append(reinterpret_cast<const char *>(&v_len), sizeof(v_len));
        msg.append(e.wr.v);
        msg.append(reinterpret_cast<const char *>(&e.stats), sizeof(e.stats));
        msg.append(reinterpret_cast<const char *>(&e.log_index), sizeof(e.log_index));
        msg.append(reinterpret_cast<const char *>(&e.term), sizeof(e.term));
        msg.append(reinterpret_cast<const char *>(&e.checksum), sizeof(e.checksum));
    }
    return msg;
}

static string build_AEres(xnt term, xnt last_log_idx_in_next_old_batch, bool was_ae_accepted) {
    char buf[1 + sizeof(int) + 2 * sizeof(xnt) + 1];
    buf[0] = AERES;
    memcpy(&buf[1], &myNodeID, sizeof(myNodeID));
    memcpy(&buf[1 + sizeof(int)], &term, sizeof(term));
    memcpy(&buf[1 + sizeof(int) + sizeof(xnt)], &last_log_idx_in_next_old_batch, sizeof(last_log_idx_in_next_old_batch));
    buf[1 + sizeof(int) + 2 * sizeof(xnt)] = was_ae_accepted ? 1 : 0;
    return string(buf, sizeof(buf));
}

static string build_SNAP(xnt term, const string &snap) {
    char buf[1 + sizeof(int) + 2 * sizeof(xnt)];
    xnt snap_len = snap.size();
    buf[0] = SNAP;
    memcpy(&buf[1], &myNodeID, sizeof(myNodeID));
    memcpy(&buf[1 + sizeof(int)], &term, sizeof(term));
    memcpy(&buf[1 + sizeof(int) + sizeof(xnt)], &snap_len, sizeof(snap_len));
    return string(buf, sizeof(buf)) + snap;
}

xnt get_cur_term() {
    lock_guard g(ROCK);
    return curTerm;
}

xnt get_commit_idx() {
    lock_guard g(ROCK);
    return commit_idx;
}

bool am_i_leader() {
    lock_guard g(ROCK);
    return role == LEADER;
}

int who_is_leader() {
    lock_guard g(ROCK);
    return leader;
}

bool am_i_caught_up() {
    lock_guard g(ROCK);
    return role == LEADER || commit_idx >= leaders_commit_idx;
}

xnt get_oldest_idx_a_follower_needs() {
    lock_guard g(ROCK);

    xnt oldest_idx = numeric_limits<xnt>::max();
    if (role != LEADER) return oldest_idx;

    for (int node = 0; node < NUM_NODES; node++) {
        bool is_connected = my_fd_to[node].load() >= 0;
        if (node == myNodeID || !is_connected) continue;
        oldest_idx = min(oldest_idx, sent_len[node]);
    }
    return oldest_idx;
}

static void broadcast(const string &msg) {
    for (int node = 0; node < NUM_NODES; node++) {
        if (node == myNodeID) continue;
        Psend(node, msg);
    }
}

static void save_tv() {
    const string tv = to_string(curTerm) + " " + to_string(votedFor) + "\n";

    int fd = open(RAFT_TMP_PATH.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
    must(fd >= 0, "open raft.tmp");

    must(write(fd, tv.data(), tv.size()) == (ssize_t)tv.size(), "write raft.tmp");

    must(fsync(fd) == 0, "fsync raft.tmp");
    close(fd);

    must(rename(RAFT_TMP_PATH.c_str(), RAFT_PATH.c_str()) == 0, "rename");

    int d = open("../output", O_RDONLY | O_DIRECTORY);
    must(d >= 0, "open output dir");
    must(fsync(d) == 0, "fsync output dir");
    close(d);
}

static void set_new_deadline() {
    deadline = steady_clock::now() + milliseconds(rand_sleep_timer_ms(election_ms(), 2 * election_ms()));
}

struct role_seen {
    xnt term;
    Raft_Role role;
    int leader;
};

static role_seen seen_now() {
    return {curTerm, role, leader};
}

static void log_change(const role_seen &was, const char *cause, int from) {
    if (was.term == curTerm && was.role == role && was.leader == leader) return;
    note("change", to_string(was.term) + " " + to_string(curTerm) + " " + to_string(static_cast<int>(was.role)) + " "
                 + to_string(static_cast<int>(role)) + " " + to_string(leader) + " " + cause + " " + to_string(from));
}

static long long us_since(steady_clock::time_point began) {
    return duration_cast<microseconds>(steady_clock::now() - began).count();
}

static string match_stat() {
    string out;
    for (int node = 0; node < NUM_NODES; node++)
        out += (node ? " " : "") + to_string(role == LEADER ? ack_len[node] : 0);
    return out;
}

static void replicate(int follower) {
    xnt last_log_idx_in_old_batch = sent_len[follower];
    xnt last_log_term_in_old_batch = 0;
    vector<entry> suffix;

    bool suffix_starts_in_snap = !get_suffix(last_log_idx_in_old_batch, last_log_term_in_old_batch, suffix);
    bool snap_sent_recently = steady_clock::now() - snap_sent[follower] <= seconds(10);
    bool is_connected = my_fd_to[follower].load() >= 0;

    if (suffix_starts_in_snap && !snap_sent_recently && is_connected) {
        snap_sent[follower] = steady_clock::now();
        note("snap_sent", to_string(follower));
        xnt term_when_SNAP = curTerm;
        thread([follower, term_when_SNAP] {
            auto read_began = steady_clock::now();
            string snap = read_snap();
            note("snap_read", to_string(follower) + " " + to_string(snap.size()) + " " + to_string(us_since(read_began)));
            Psend(follower, build_SNAP(term_when_SNAP, snap));
        }).detach();
        return;
    }

    Psend(follower, build_AE(curTerm, last_log_idx_in_old_batch, last_log_term_in_old_batch, commit_idx, suffix));
}

static void commit_log_entries() {
    vector<xnt> acks = ack_len;
    sort(acks.begin(), acks.end(), greater<>());
    xnt ready = acks[NUM_NODES / 2];

    if (ready > commit_idx && get_term(ready) == curTerm) {
        decide_taken(ready);
        apply_entries(ready);
        commit_idx = ready;
        committed.notify_all();

        if (!ready_noted && role == LEADER && commit_idx >= noop_idx) {
            ready_noted = true;
            note("ready", to_string(curTerm) + " " + to_string(noop_idx));
        }
    }
}

static void startELEC() {

    xnt term_when_ELEC_started;
    xnt log_index;
    xnt term_of_last_log_entry;

    {
        lock_guard g(ROCK);

        if (steady_clock::now() < deadline.load()) return;
        set_new_deadline();
        if (role == LEADER) return;
        const role_seen was = seen_now();

        // TODO : PRE VOTE!!!
        curTerm++;
        role = CANDIDATE;
        votedFor = myNodeID;
        in_votes.clear();
        in_votes.insert(myNodeID);
        leader = NO_LEADER;

        save_tv();
        note("elec", to_string(curTerm));
        log_change(was, "timeout", myNodeID);

        term_when_ELEC_started = curTerm;
        get_log_idx_and_last_log_term(log_index, term_of_last_log_entry);
    }

    broadcast(build_Vreq(term_when_ELEC_started, log_index, term_of_last_log_entry));
}

static void Ethread() {
    while (true) {
        sleep_for(milliseconds(10));
        if (steady_clock::now() >= deadline.load())
            startELEC();
    }
}

static void HBthread() {
    while (true) {
        sleep_for(milliseconds(heartbeat_ms()));

        lock_guard g(ROCK);
        if (role != LEADER) continue;

        // TODO : CHECKQUORUM!!!
        for (int node = 0; node < NUM_NODES; node++) {
            if (node == myNodeID) continue;
            replicate(node);
        }
    }
}

static void SYNCthread() {
    unique_lock g(ROCK);
    while (true) {
        if (!appended.wait_for(g, milliseconds(heartbeat_ms()), [] { return role == LEADER && ack_len[myNodeID] < get_log_idx(); }))
            continue;

        xnt term_when_SYNC = curTerm;
        g.unlock();
        xnt synced = sync_wal();
        g.lock();

        if (role != LEADER || curTerm != term_when_SYNC || synced <= ack_len[myNodeID]) continue;
        ack_len[myNodeID] = synced;
        commit_log_entries();
    }
}

static void STATthread() {
    while (true) {
        sleep_for(milliseconds(250));

        lock_guard g(ROCK);
        note("stat", to_string(curTerm) + " " + to_string(role) + " " + to_string(leader) + " "
                   + to_string(commit_idx) + " " + log_stat() + " " + net_stat() + " " + to_string(get_notes_lost())
                   + " " + rcv_stat() + " " + match_stat());
    }
}

void raft_init() {

    curTerm = 0;
    votedFor = NO_VOTE;

    ifstream f(RAFT_PATH);
    bool isReboot = f.is_open() && (f >> curTerm >> votedFor);

    role = FOLLOWER;
    leader = NO_LEADER;
    in_votes.clear();
    commit_idx = get_applied_idx();
    leaders_commit_idx = 0;
    sent_len.assign(NUM_NODES, 0);
    ack_len.assign(NUM_NODES, 0);
    snap_sent.assign(NUM_NODES, steady_clock::time_point{});

    set_new_deadline();
    thread(Ethread).detach();
    thread(HBthread).detach();
    thread(SYNCthread).detach();
    thread(STATthread).detach();
}

static constexpr auto COMMIT_WAIT = milliseconds(2000);

// returns how the write ended, a Write_End
int onWrite(const string &k, const string &v) {
    unique_lock g(ROCK);
    this_write = {};
    this_write.locked = steady_clock::now();

    if (role != LEADER) return this_write.end = W_LOST_BEFORE;

    const xnt my_term = curTerm;
    const xnt my_idx  = append_entry(k, v, my_term);
    this_write.appended = steady_clock::now();
    taken[my_idx] = {my_term, k, v};
    taken_write &mine = taken[my_idx];

    for (int node = 0; node < NUM_NODES; node++) {
        if (node == myNodeID || sent_len[node] != my_idx - 1) continue;
        replicate(node);
        this_write.sent_now++;
    }

    appended.notify_one();

    const auto give_up_at = steady_clock::now() + COMMIT_WAIT;
    while (!mine.decided && curTerm == my_term && steady_clock::now() < give_up_at)
        committed.wait_for(g, milliseconds(50));
    this_write.done = steady_clock::now();

    // once the commit index passed it, what got committed there decides it for sure, even if this node stepped down
    int end = curTerm != my_term ? W_STEPPED_DOWN : W_COMMIT_TIMEOUT;
    if (mine.decided && mine.committed_term == my_term) end = W_COMMITTED;
    else if (mine.decided && mine.committed_term != 0) end = W_OVERWRITTEN;

    if (end == W_STEPPED_DOWN || end == W_COMMIT_TIMEOUT) mine.answered = true;
    if (mine.decided) {
        if (mine.answered) note_fate(my_idx, mine);
        taken.erase(my_idx);
    }
    return this_write.end = end;
}

void onAE(int leader_id, xnt term, xnt last_log_idx_in_old_batch, xnt last_log_term_in_old_batch,
    xnt leader_commit, const vector<entry> &suffix) {

    xnt term_when_AE;
    xnt last_log_idx_in_next_old_batch = 0;
    bool are_we_accepting_ae = false;

    {
        lock_guard g(ROCK);
        const role_seen was = seen_now();

        if (term > curTerm) {
            curTerm = term;
            votedFor = NO_VOTE;
            save_tv();
        }

        if (term == curTerm) {
            role = FOLLOWER;
            leader = leader_id;
            leaders_commit_idx = leader_commit;
            set_new_deadline();
        }
        log_change(was, "ae", leader_id);

        if (term == curTerm && log_ok(last_log_idx_in_old_batch, last_log_term_in_old_batch)) {
            append_entries(suffix);
            last_log_idx_in_next_old_batch = last_log_idx_in_old_batch + suffix.size();
            are_we_accepting_ae = true;

            xnt new_commit = min(leader_commit, last_log_idx_in_next_old_batch);
            if (new_commit > commit_idx) {
                decide_taken(new_commit);
                apply_entries(new_commit);
                commit_idx = new_commit;
            }
        } else {
            xnt log_len = get_log_idx();
            last_log_idx_in_next_old_batch = log_len < last_log_idx_in_old_batch ? log_len : commit_idx;
        }

        term_when_AE = curTerm;
    }

    Psend(leader_id, build_AEres(term_when_AE, last_log_idx_in_next_old_batch, are_we_accepting_ae));
}

void onAERes(int f_ID, xnt f_Term, xnt last_log_idx_in_next_old_batch, bool was_ae_accepted) {
    lock_guard g(ROCK);
    const role_seen was = seen_now();

    if (f_Term < curTerm)
        return;

    if (f_Term > curTerm) {
        curTerm = f_Term;
        role = FOLLOWER;
        votedFor = NO_VOTE;
        leader = NO_LEADER;
        save_tv();
        set_new_deadline();
        log_change(was, "aeres", f_ID);
        return;
    }

    if (role != LEADER || f_ID < 0 || f_ID >= NUM_NODES)
        return;

    if (was_ae_accepted && last_log_idx_in_next_old_batch >= ack_len[f_ID]) {
        bool progress = last_log_idx_in_next_old_batch > ack_len[f_ID];
        sent_len[f_ID] = last_log_idx_in_next_old_batch;
        ack_len[f_ID] = last_log_idx_in_next_old_batch;
        commit_log_entries();

        if (progress && last_log_idx_in_next_old_batch < get_log_idx())
            replicate(f_ID);
    } else if (!was_ae_accepted && sent_len[f_ID] > last_log_idx_in_next_old_batch) {
        sent_len[f_ID] = last_log_idx_in_next_old_batch;
        replicate(f_ID);
    }
}

void onSnap(int leader_id, xnt term, const string &snap) {

    xnt term_when_SNAP;
    xnt last_log_idx_in_next_old_batch = 0;
    bool was_ae_accepted = false;

    {
        lock_guard g(ROCK);
        const role_seen was = seen_now();

        if (term > curTerm) {
            curTerm = term;
            votedFor = NO_VOTE;
            save_tv();
        }

        if (term == curTerm) {
            role = FOLLOWER;
            leader = leader_id;
            auto install_began = steady_clock::now();
            last_log_idx_in_next_old_batch = install_snap(snap);
            note("snap_installed", to_string(last_log_idx_in_next_old_batch) + " " + to_string(us_since(install_began)) + " " + to_string(snap.size()));
            decide_taken(last_log_idx_in_next_old_batch);
            commit_idx = max(commit_idx, last_log_idx_in_next_old_batch);
            was_ae_accepted = true;
            set_new_deadline();
        }
        log_change(was, "snap", leader_id);

        term_when_SNAP = curTerm;
    }

    Psend(leader_id, build_AEres(term_when_SNAP, last_log_idx_in_next_old_batch, was_ae_accepted));
}

void onVReq(int c_ID, xnt c_Term, xnt c_LogIDX, xnt c_LogTERM) {

    xnt term_when_VR;
    bool yes_or_no;

    {
        lock_guard g(ROCK);
        const role_seen was = seen_now();

        if (c_Term > curTerm) {
            curTerm = c_Term;
            role = FOLLOWER;
            votedFor = NO_VOTE;
            leader = NO_LEADER;
            save_tv();
        }

        xnt my_LogIDX;
        xnt my_LogTERM;
        get_log_idx_and_last_log_term(my_LogIDX, my_LogTERM);

        bool logOk = (c_LogTERM > my_LogTERM) ||
            (c_LogTERM == my_LogTERM && c_LogIDX >= my_LogIDX);

        bool termOk = (c_Term == curTerm);
        bool voteOk = (votedFor == NO_VOTE || votedFor == c_ID);

        yes_or_no = termOk && logOk && voteOk;

        if (yes_or_no) {
            votedFor = c_ID;
            save_tv();
            set_new_deadline();
            note("vote", to_string(curTerm) + " " + to_string(c_ID));
        }

        const char *why = yes_or_no ? "ok" : !termOk ? "old_term" : !logOk ? "log_behind" : "voted_other";
        note("vote_in", to_string(c_ID) + " " + to_string(c_Term) + " " + to_string(curTerm) + " " + (yes_or_no ? "1 " : "0 ") + why
                      + " " + to_string(my_LogIDX) + " " + to_string(my_LogTERM) + " " + to_string(c_LogIDX) + " " + to_string(c_LogTERM)
                      + " " + to_string(votedFor));
        log_change(was, "vreq", c_ID);

        term_when_VR = curTerm;
    }

    Psend(c_ID, build_Vres(term_when_VR, yes_or_no));
}

void onVRes(int c_ID, xnt c_Term, bool was_vote_granted) {
    lock_guard g(ROCK);
    const role_seen was = seen_now();
    note("vote_back", to_string(c_ID) + " " + to_string(c_Term) + " " + (was_vote_granted ? "1 " : "0 ")
                    + to_string(curTerm) + " " + to_string(static_cast<int>(role)));

    if (c_Term < curTerm)
        return;

    if (c_Term > curTerm) {
        curTerm = c_Term;
        role = FOLLOWER;
        votedFor = NO_VOTE;
        leader = NO_LEADER;
        in_votes.clear();
        save_tv();
        set_new_deadline();
        log_change(was, "vres", c_ID);
        return;
    }

    if (role != CANDIDATE || !was_vote_granted)
        return;

    in_votes.insert(c_ID);

    if (in_votes.size() >= NUM_NODES / 2 + 1) {
        role = LEADER;
        leader = myNodeID;
        note("leader", to_string(curTerm));

        xnt log_len = get_log_idx();
        sent_len.assign(NUM_NODES, log_len);
        ack_len.assign(NUM_NODES, 0);

        noop_idx = append_entry(NO_OP, NO_OP, curTerm);
        ready_noted = false;
        note("noop", to_string(curTerm) + " " + to_string(noop_idx));
        log_change(was, "won", myNodeID);

        for (int node = 0; node < NUM_NODES; node++) {
            if (node == myNodeID) continue;
            replicate(node);
        }
        appended.notify_one();
    }
}
