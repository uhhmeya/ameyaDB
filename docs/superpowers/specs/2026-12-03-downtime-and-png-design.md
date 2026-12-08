# Downtime that skips impossible-leader time, "downtime causes", PNG download

## Why
Availability should measure ameyaDB, not how harsh the chaos test was. Time when the faults
made electing a leader impossible says nothing about the implementation, so it is not downtime.

## Decided with Ameya
- An outage is more than 100ms with no ACK, counting only time when a leader was possible.
  No-leader time is cut out of every ACK gap; each leftover piece counts only if it is still over 100ms.
- "No leader possible": no node is up (alive, not frozen) and linked both ways to 2 others,
  from the nodes' own fault records. This is the rule behind today's "no majority possible" cause.
- Downtime = sum of outages. Availability = 1 - downtime / (fault window - no-leader time).
- Failure detection, elections and TCP reconnects after a majority returns still count.
- "no majority possible" leaves the cause table; a stat shows the time not counted.
- test.py's 100ms-polled copy of the rule (oos_avoidable / oos_unavoidable) is removed.
- Runs saved before this were scored the old way: re-run the baseline before compare.py.
- "why writes stopped" is renamed "downtime causes".
- The download button produces one PNG of the run page as it looks on screen (replaces the .txt).
- The "open a run you downloaded" feature is removed completely.

## Approaches
- Source of "no leader possible": explain.py's model (picked: exact times from node records, same
  rule as the existing cause, recomputable from a saved raw.json) vs test.py's poll (100ms steps, as
  coarse as the threshold) vs new bookkeeping in chaos.py (duplicates the rule; harness intent, not
  when nodes applied the faults).
- PNG: capture the page in the browser with modern-screenshot (picked) vs a headless browser on the
  bastion (heavy, needs the run data there) vs the screen-capture API (permission prompt, visible area only).

## Builder's calls
- explain.py owns outages, downtime, availability and the no-leader time; judge_run stops computing
  them. If explain crashes on a run, the page shows "–" for them instead of a wrong number.
- The "out of service" stat is renamed "downtime" to match.
- Failed writes that began while no leader was possible say "no leader possible" under "mostly while".
- Lost-throughput "expected" counts only time when a leader was possible.
- PNG: modern-screenshot (no dependencies, maintained, embeds only the fonts the page uses, leaves the
  page's CSS alone). Whole page, up to 2x scale, capped under Safari's canvas limit; the download button
  itself is left out; saved as <run id>.png.
- With the open-run feature gone, nothing in the browser reads the run's raw records, so test.py stops
  sending them to the browser (runs still save raw.json on the bastion). reportText (.txt) is deleted.
- compare.py: "out of service (s)" becomes "downtime (s)", "availability" is added, "no majority possible" dropped.
- modern-screenshot is added to package.json / package-lock.json and placed in node_modules so
  `npm run dev` works without a manual install.

## Not changing
What counts as an ACK, the 100ms threshold, ack rate, latency, the safety checks, old saved runs.
