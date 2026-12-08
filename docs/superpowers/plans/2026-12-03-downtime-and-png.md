# Downtime Without Impossible-Leader Time + PNG Download Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop counting time when no leader could exist as downtime, rename the cause section "downtime causes", make the run page's download button save one PNG of the page, and remove the open-a-downloaded-run feature.

**Architecture:** explain.py already rebuilds who was up and which links worked from the nodes' own records. It gains `no_leader_spans()` and becomes the one place that scores outages, downtime and availability (merged into the summary's metrics by `explain.add_to`). `checks.find_outages` learns to cut spans out of ACK gaps. The frontend reads the new metrics; a new `png.ts` captures the page with modern-screenshot.

**Tech Stack:** Python 3 stdlib (runner: `cd test && python3 selftest.py`), React 19 + TypeScript + Vite 8, modern-screenshot 4.7.

**Spec:** docs/superpowers/specs/2026-12-03-downtime-and-png-design.md

## Global Constraints

- An outage is a stretch of more than 100ms (`checks.OUTAGE_MIN_SEC = 0.1`, strict `>`) with no ACK, counting only time when a leader was possible.
- No leader possible at t  <=>  `not any(model.could_lead_net(node, t) for node in range(NUM_NODES))`.
- availability = 1 - oos / (window[2] - window[0] - no_leader); `None` when that denominator <= 0.
- Metric keys merged into `summary["metrics"]`: `availability` (4 dp), `oos` (2 dp), `no_leader` (2 dp), `outages` (count), `longest_outage` (2 dp).
- UI copy: section title `downtime causes`; stats `availability`, `downtime`, `no leader possible`; failed-write label `no leader possible`.
- PNG: one file `<run id>.png` of the whole `.screen` element; scale = min(devicePixelRatio, 2, sqrt(16,000,000 / (w*h))); the download button is left out.
- Only new dependency: `modern-screenshot@^4.7.0`. Never run `npm install` from Linux into the Mac's node_modules (darwin binaries).
- Python stays 3.9-compatible (the bastion runs test.py): no `match`, no `X | Y` annotations.
- No commits: leave everything in the working tree for Ameya.

## Review Focus

- An ACK lands just after the majority is lost (an in-flight commit), so a gap starts inside a no-leader span: still cut cleanly, no reversed pieces. Test in Task 1.
- A leader is never possible in the whole window: availability is `None`, not a ZeroDivisionError. Test in Task 2.
- explain crashes on a run: downtime and availability show `–`, not `0.0s`. Check in Task 6.
- A very tall page: the PNG must not come out blank in Safari (canvas area limit). `pngScale` check in Task 6.
- Google Fonts unreachable: the PNG is still saved with fallback fonts instead of hanging. Exercised in Task 6 (the cloud copy cannot reach Google Fonts).

---

### Task 1: Cut no-leader spans out of ACK gaps

**Files:** Modify `test/checks.py` (`find_outages`). Test `test/selftest.py`.

**Interfaces:**
- Produces: `checks.find_outages(ack_times, start, end, min_gap, excluding=()) -> list[tuple[float, float]]`. `excluding` is a sorted list of non-overlapping `(t0, t1)` spans; the result is the ACK gaps minus those spans, keeping pieces longer than `min_gap`. Piece ends are copied from gap or span ends (no arithmetic).

- [ ] **Step 1: Add failing tests after `test_acks_outside_the_window_are_ignored`**

```python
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
```

- [ ] **Step 2: Run `cd test && python3 selftest.py`.** Expected: 5 `FAIL` lines (TypeError: too many positional arguments).
- [ ] **Step 3: Implement `excluding` in `find_outages`.** Find the gaps as today, then subtract the spans from each gap (both are sorted: walk the spans with an index) and keep pieces with `t1 - t0 > min_gap`.
- [ ] **Step 4: Run `cd test && python3 selftest.py`.** Expected: `103/103 passed`.

### Task 2: explain.py finds no-leader time and scores outages with it

**Files:** Modify `test/explain.py` (`CAUSES`, `Decider.decide`, new `no_leader_spans`, `explain`, `headline`, `main`; delete its `find_outages` wrapper). Test `test/selftest.py`.

**Interfaces:**
- Consumes: `checks.find_outages(..., excluding)` (Task 1).
- Produces: `explain.no_leader_spans(model, window) -> list[tuple[float, float]]` (merged, clipped to `[window[0], window[2]]`). `explain.explain()` result gains `"no_leader"` (seconds) and `"availability"` (float or None). `headline(result)` adds `availability`, `oos`, `no_leader`, `outages`, `longest_outage`. `"no_majority"` is no longer a cause key.

- [ ] **Step 1: Tests.** Replace `test_explain_a_majority_crash_is_no_majority_and_its_elections_are_hopeless` with the first test below and add the other two:

```python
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
```

  In `test_explain_a_leader_waiting_on_a_snapshot_is_catching_up` replace `near(by["no_majority"], 3.0)` with `near(result["no_leader"], 3.0)`. In `test_explain_add_to_puts_the_result_and_its_headline_in_the_summary` replace the last assert with:

```python
    assert all(key in summary["metrics"] for key in ("availability", "oos", "no_leader", "outages", "longest_outage", "elections_necessary"))
    assert "oos_no_majority" not in summary["metrics"]
```

- [ ] **Step 2: Run `cd test && python3 selftest.py`.** Expected: FAIL lines for the 5 tests above.
- [ ] **Step 3: Implement.** `no_leader_spans`: change points are the window ends plus every time in the `alive`, `frozen`, `allowed` and `knobs` Timelines inside the window; test each piece at its midpoint with the Global Constraints rule; merge neighbours. `explain()`: score outages with `checks.find_outages(acks, window[0], window[2], checks.OUTAGE_MIN_SEC, spans)` and add `no_leader` and `availability` per Global Constraints. Drop the `no_majority` row from `CAUSES` and its line from `Decider.decide`. `main()` prints `downtime: X.XXs, availability Y.Y%, not counted (no leader possible): Z.ZZs`.
- [ ] **Step 4: Run `cd test && python3 selftest.py`.** Expected: all pass.

### Task 3: Failed writes and lost throughput know about no-leader time

**Files:** Modify `test/explain.py` (`explain_writes`, its call in `explain`). Test `test/selftest.py`.

**Interfaces:**
- Consumes: `no_leader_spans` (Task 2).
- Produces: `explain_writes(log, model, segments, window, healthy_per_sec, oos, no_leader=())`. A failed write that began inside a span gets `during` key `"no leader possible"`. `throughput.seconds` and `throughput.expected` cover only time when a leader was possible.

- [ ] **Step 1: Add failing tests after `test_lost_throughput_splits_into_outage_time_and_slow_time`**

```python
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
```

- [ ] **Step 2: Run `cd test && python3 selftest.py`.** Expected: 2 FAIL lines.
- [ ] **Step 3: Implement** the `no_leader` parameter (bisect on span starts) and pass `spans` from `explain()`.
- [ ] **Step 4: Run `cd test && python3 selftest.py`.** Expected: all pass.

### Task 4: test.py, compare.py and the README follow

**Files:** Modify `test/test.py`, `test/checks.py` (delete `overlap`), `test/compare.py`, `README.md`. Test `test/selftest.py`.

**Interfaces:**
- Consumes: the metrics from Task 2, which arrive through `explain.add_to`.

- [ ] **Step 1: Test.** Delete `test_overlap_only_counts_time_inside_both`; add:

```python
def test_compare_shows_availability_and_downtime_but_not_no_majority():
    rows = {row[0]: row for row in compare.ROWS}
    assert rows["availability"][2] is False and rows["oos"][1] == "downtime (s)" and "oos_no_majority" not in rows
```

- [ ] **Step 2: Run `cd test && python3 selftest.py`.** Expected: 1 FAIL line.
- [ ] **Step 3: Implement.** `compare.ROWS`: `("availability", "availability", False)` first, the `oos` label becomes `downtime (s)`, the `oos_no_majority` row goes. `test.py`: `judge_run` stops computing outages (delete `outages`, `could_have_led`, `oos`, `oos_avoidable`, the metrics `availability`, `oos`, `oos_avoidable`, `oos_unavoidable`, `outages`, `longest_outage`, and the summary's `outages`); delete `viable_log`, `watch_viable_4ever`, `viable_spans` and their uses in `run_one`; delete `await send_to_browser({"raw": raw})`. Delete `checks.overlap`. README "Performance specifics": replace the two downtime sentences with "An outage is more than 0.1s with no ACK to any client, counting only time when a leader was possible (some node up and linked both ways to 2 others). Downtime is the sum of outages. Availability = 1 - downtime / time a leader was possible."
- [ ] **Step 4: Verify.** `cd test && python3 selftest.py` all pass; `python3 -m py_compile test.py compare.py checks.py explain.py` silent; `grep -n "viable_log\|overlap\|oos_avoidable\|\"raw\": raw" *.py` finds nothing except `raw_for_run`.

### Task 5: Frontend: downtime naming and stats, open-run feature removed

**Files:** Modify `yap/frontend/src/report.ts`, `pages/debug.tsx` (title), `charts/story.tsx`, `pages/landing.tsx`, `app.tsx`, `hooks/useRelay.tsx`, `global.css`.

**Interfaces:**
- Consumes: metric keys `availability`, `oos`, `no_leader`.
- Produces: `statsOf(summary)` (same signature); `reportText` deleted; `useRelay()` no longer returns `openSavedRun`; `Recording` has no `raw`; `Summary` has no `outages`.

- [ ] **Step 1: statsOf.** `availability`: `fmtPct(metrics.availability)`, about "share of the time a leader was possible that the cluster was acking writes". `downtime` (was "out of service"): `–` when `metrics.oos` is null/undefined, else `${oos.toFixed(1)}s`, about "every gap of over 100ms with no write acked while a leader was possible, added up". `no leader possible`, only when `metrics.no_leader != null`: `${no_leader.toFixed(1)}s`, about "time the faults left no node up and linked both ways to 2 others: not downtime, and left out of availability". Delete `reportText` and imports it alone used.
- [ ] **Step 2: Copy.** debug.tsx `<h2>downtime causes</h2>`. CausesTable empty state: "no downtime: acks never stopped for over 100ms while a leader was possible".
- [ ] **Step 3: Remove the open-run feature.** landing.tsx: `onFile`, the label/input, the `openSavedRun` prop and imports only they used. app.tsx: `openSavedRun`. useRelay.tsx: `openSavedRun`, `Recording.raw`, `raw` in `emptyRecording`, the `update.raw` line, `Summary.outages`. global.css: `.open-saved`, `.open-saved input`, and the `.open-saved:has(input:focus-visible),` selector line.
- [ ] **Step 4: Verify in a Linux copy with `npm ci`.** `npx tsc -b` no errors; `npx oxlint` 0 errors; `grep -rn "openSavedRun\|open-saved\|reportText\|\.raw\b" src` finds nothing.

### Task 6: Download button saves one PNG of the page

**Files:** Create `yap/frontend/src/png.ts`. Modify `pages/debug.tsx`, `package.json`, `package-lock.json`; add `node_modules/modern-screenshot` on Ameya's machine.

**Interfaces:**
- Produces: `pngScale(width: number, height: number, devicePixelRatio: number): number` and `savePng(node: HTMLElement, filename: string): Promise<void>` in png.ts.

- [ ] **Step 1: Dependency.** In a scratch copy of package.json + package-lock.json run `npm install modern-screenshot@^4.7.0 --package-lock-only --ignore-scripts --no-audit --no-fund`; confirm the diff adds only modern-screenshot; write both back. `npm pack` the locked version, check its sha512 equals the lockfile `integrity`, extract it into `yap/frontend/node_modules/modern-screenshot` (pure JS).
- [ ] **Step 2: png.ts.** `pngScale` per Global Constraints. `savePng`: `domToBlob(node, { scale, backgroundColor: getComputedStyle(document.body).backgroundColor, filter: skip elements with data-png="skip", timeout: 10000 })` sized from `node.scrollWidth`/`scrollHeight`, then download through an object URL and revoke it.
- [ ] **Step 3: Check pngScale** with node in the Linux copy: `pngScale(1440, 2800, 2)` ~ 1.99, `pngScale(1440, 9000, 2)` ~ 1.11, `pngScale(1440, 900, 1) === 1`, and `w*h*s*s <= 16e6` for each.
- [ ] **Step 4: debug.tsx.** Ref on the `.screen` div; the button gets `data-png="skip"`, shows `saving…` and is disabled while capturing, else `download this run`; `downloadReport` is deleted.
- [ ] **Step 5: Verify in the Linux copy.** `npx tsc -b`, `npx oxlint`, `npx vite build` pass. Playwright + Chrome on `vite preview` with a fixture run in sessionStorage `ameyaDB:lastRun`: clicking the button downloads `<id>.png`, its size is the page size times the scale, and viewing it shows the page. A second fixture with no `explain` and no outage metrics shows `–` for downtime and availability.
