"""Phase 2: worker edge cases against the live stack: bad output, rate limits, outage + circuit
breaker, identical bursts, load, a worker killed mid-ticket, graceful shutdown, database outage.
Restarts the workers with different settings for each scenario."""
import json
import os
import subprocess
import sys
import threading
import time
import uuid

from harness import ENV, PROJECT, check, compose, req, reset, section, sql, stack, submit, summary, ticket, wait_for

FAST = {"BACKOFF_BASE_MS": "1000", "WORKER_POLL_INTERVAL_MS": "200", "FAKE_LATENCY_MS": "100"}


def workers(**overrides):
    env = dict(ENV, **FAST)
    env.update({k: str(v) for k, v in overrides.items()})
    compose("up", "-d", "--wait", "worker", env=env)


def events(tid):
    return req("GET", f"/v1/tickets/{tid}/events", key=True)[2]["data"]


def status(tid):
    return sql(f"select status from tickets where id='{tid}'")


def worker_logs(since="60s"):
    return subprocess.run(["docker", "compose", "logs", "worker", "--since", since], cwd=PROJECT,
                          env=ENV, capture_output=True, text=True).stdout


# --------------------------------------------------------------------------------------------
stack(SUBMIT_RATE_LIMIT_PER_MINUTE=100000)

section("Bad model output -> retried in-claim -> needs_review, nothing stored")
reset()
workers(FAKE_MODE="malformed")
ids = [submit(f"Malformed {i}", f"Body {i}", "bad@example.com")[2]["id"] for i in range(3)]
wait_for(lambda: all(status(i) == "needs_review" for i in ids), timeout=30)
check("all tickets end in needs_review", all(status(i) == "needs_review" for i in ids), [status(i) for i in ids])
check("no triage_results rows for them", sql("select count(*) from triage_results") == "0")
check("no cache rows written", sql("select count(*) from triage_cache") == "0")
t = ticket(ids[0])
check("last_error names the problems", "category" in (t["lastError"] or "") and "3 times" in t["lastError"], t["lastError"])
check("bad-output retries did not use the attempt budget", t["attempts"] == 1, t["attempts"])
calls = sql(f"select count(*) || ',' || bool_and(outcome='invalid_output') || ',' || bool_and(raw_output is not null) from llm_calls where ticket_id='{ids[0]}' and purpose='triage'")
check("3 triage calls logged as invalid_output with the raw output", calls == "3,true,true", calls)
check("event reason validation_failed", events(ids[0])[-1]["reason"] == "validation_failed")
s, _, b = req("POST", f"/v1/tickets/{ids[0]}/requeue", key=True)
check("requeue a needs_review ticket -> 202", s == 202, s)
wait_for(lambda: status(ids[0]) == "needs_review", timeout=20)
check("still-broken model -> needs_review again", status(ids[0]) == "needs_review")
workers(FAKE_MODE="none")
req("POST", f"/v1/tickets/{ids[0]}/requeue", key=True)
wait_for(lambda: status(ids[0]) == "triaged", timeout=20)
check("after the model is fixed, requeue -> triaged", status(ids[0]) == "triaged")
check("requeue gave a fresh attempt budget", ticket(ids[0])["attempts"] == 1, ticket(ids[0])["attempts"])

# --------------------------------------------------------------------------------------------
section("Rate limited -> released with backoff honouring Retry-After (fake: 2 s)")
reset()
workers(FAKE_MODE="rate_limit")
tid = submit("Rate limited", "Please help", "rl@example.com")[2]["id"]
wait_for(lambda: len([e for e in events(tid) if e["reason"] == "rate_limited"]) >= 3, timeout=40)
retries = [e for e in events(tid) if e["reason"] == "rate_limited"]
delays = [e["detail"]["delayMs"] for e in retries]
check("ticket keeps being retried (>= 3 retries seen)", len(retries) >= 3, len(retries))
check("every delay >= Retry-After (2000 ms)", all(d >= 2000 for d in delays), delays)
check("delays never shrink", all(b >= a for a, b in zip(delays, delays[1:])), delays)
check("between attempts the ticket is queued with no lease", sql(f"select status || ',' || (lock_token is null) from tickets where id='{tid}'") in ("queued,true", "processing,false"))
check("no result stored while failing", sql("select count(*) from triage_results") == "0")
workers(FAKE_MODE="none")
wait_for(lambda: status(tid) == "triaged", timeout=40)
check("recovers and triages once the provider is healthy", status(tid) == "triaged", status(tid))

# --------------------------------------------------------------------------------------------
section("Provider outage -> circuit breaker stops claiming; tickets keep their attempts")
reset()
workers(FAKE_MODE="outage", BREAKER_FAILURE_THRESHOLD=3, BREAKER_COOLDOWN_MS=60000)
ids = [submit(f"Outage {i}", f"Problem {i}", "out@example.com")[2]["id"] for i in range(20)]
time.sleep(10)
logs = worker_logs("30s")
check("breaker opened (logged)", '"to":"open"' in logs)
attempts = [int(a) for a in sql("select attempts from tickets").split()]
untouched = sum(1 for a in attempts if a == 0)
check("most tickets never claimed during the outage", untouched >= 10, f"{untouched}/20 untouched, attempts={sorted(attempts)}")
check("no ticket failed because of the outage", sql("select count(*) from tickets where status='failed'") == "0")
workers(FAKE_MODE="none")
wait_for(lambda: sql("select count(*) from tickets where status='triaged'") == "20", timeout=60)
check("after recovery the whole backlog is triaged", sql("select count(*) from tickets where status='triaged'") == "20")

# --------------------------------------------------------------------------------------------
section("Burst of identical tickets -> one paid call, the rest cache hits + linked duplicates")
reset()
workers(FAKE_MODE="none", FAKE_LATENCY_MS=500)
results = []
def fire():
    results.append(submit("Checkout is down", "Every payment fails with error 500", "burst@example.com")[2]["id"])
threads = [threading.Thread(target=fire) for _ in range(10)]
[t.start() for t in threads]
[t.join() for t in threads]
wait_for(lambda: sql("select count(*) from tickets where status='triaged'") == "10", timeout=60)
check("all 10 triaged", sql("select count(*) from tickets where status='triaged'") == "10")
check("exactly ONE paid triage call", sql("select count(*) from llm_calls where purpose='triage'") == "1",
      sql("select count(*) from llm_calls where purpose='triage'"))
check("9 results from the cache", sql("select count(*) from triage_results where source='cache'") == "9")
check("9 linked as duplicates", sql("select count(*) from tickets where duplicate_of_ticket_id is not null") == "9")
check("duplicates point at an earlier ticket of the same customer",
      sql("select count(*) from tickets d join tickets o on o.id=d.duplicate_of_ticket_id where o.customer_email<>d.customer_email") == "0")

# --------------------------------------------------------------------------------------------
section("Load: 300 distinct tickets, 2 workers -> each processed exactly once")
reset()
workers(FAKE_MODE="none", FAKE_LATENCY_MS=50, WORKER_CONCURRENCY=5)
from concurrent.futures import ThreadPoolExecutor
with ThreadPoolExecutor(20) as pool:
    codes = list(pool.map(lambda i: submit(f"Load {i}", f"Unique problem {uuid.uuid4()}", f"load{i % 30}@example.com")[0], range(300)))
check("all 300 submits accepted", codes.count(202) == 300, {c: codes.count(c) for c in set(codes)})
wait_for(lambda: sql("select count(*) from tickets where status='triaged'") == "300", timeout=120, every=1)
check("all 300 triaged", sql("select count(*) from tickets where status='triaged'") == "300", sql("select status, count(*) from tickets group by 1"))
check("exactly one result per ticket", sql("select count(*) from triage_results") == "300")
check("no ticket was claimed twice", sql("select count(*) from (select ticket_id from ticket_events where reason in ('claimed','lease_expired') group by 1 having count(*) > 1) x") == "0")
check("one paid triage call per ticket (no duplicate work)", sql("select count(*) from (select ticket_id from llm_calls where purpose='triage' group by 1 having count(*) > 1) x") == "0")
check("both workers shared the load", sql("select count(distinct last_claimed_by) from tickets") == "2", sql("select last_claimed_by, count(*) from tickets group by 1"))

# --------------------------------------------------------------------------------------------
section("Worker killed mid-ticket (SIGKILL) -> lease expires -> another worker finishes it")
reset()
workers(FAKE_MODE="none", FAKE_LATENCY_MS=15000, LEASE_SECONDS=25, LLM_TIMEOUT_MS=20000, WORKER_CONCURRENCY=1)
tid = submit("Crash test", "Worker dies while handling this", "crash@example.com")[2]["id"]
holder = wait_for(lambda: sql(f"select last_claimed_by from tickets where id='{tid}' and status='processing'"), timeout=15)
check("ticket claimed and processing", bool(holder), holder)
host = holder.split(":")[1]
container = subprocess.run(["docker", "ps", "-q", "--filter", f"id={host}"], env=ENV, capture_output=True, text=True).stdout.strip()
subprocess.run(["docker", "kill", "--signal", "KILL", container], env=ENV, capture_output=True)
check("killed the worker holding it", bool(container), host)
wait_for(lambda: status(tid) == "triaged", timeout=90, every=1)
ev = [e["reason"] for e in events(tid)]
check("ticket reclaimed after the lease expired", "lease_expired" in ev, ev)
check("ticket finally triaged", status(tid) == "triaged", status(tid))
check("exactly one result despite the crash", sql(f"select count(*) from triage_results where ticket_id='{tid}'") == "1")

# --------------------------------------------------------------------------------------------
section("Graceful shutdown with a ticket in flight -> released, attempt refunded")
reset()
workers(FAKE_MODE="none", FAKE_LATENCY_MS=15000, SHUTDOWN_TIMEOUT_MS=2000, WORKER_CONCURRENCY=1)
tid = submit("Shutdown test", "Worker stops while handling this", "stop@example.com")[2]["id"]
wait_for(lambda: status(tid) == "processing", timeout=15)
subprocess.run(["docker", "compose", "stop", "worker"], cwd=PROJECT, env=ENV, capture_output=True)
row = sql(f"select status || ',' || attempts || ',' || (lock_token is null) from tickets where id='{tid}'")
check("released to queued, attempt refunded, lease cleared", row == "queued,0,true", row)
check("event reason shutdown", events(tid)[-1]["reason"] == "shutdown", events(tid)[-1])
logs = worker_logs("40s")
check("workers logged a clean shutdown", '"msg":"process.shutdown_complete"' in logs)
workers(FAKE_MODE="none")
wait_for(lambda: status(tid) == "triaged", timeout=30)
check("picked up again after restart and triaged", status(tid) == "triaged")

# --------------------------------------------------------------------------------------------
section("Database outage -> 503, workers wait, nobody crashes")
reset()
workers(FAKE_MODE="none")
subprocess.run(["docker", "compose", "stop", "db"], cwd=PROJECT, env=ENV, capture_output=True)
s, h, b = submit("During outage", "x", "db@example.com")
check("submit -> 503 with Retry-After", s == 503 and "retry-after" in h, (s, b))
check("health -> 503", req("GET", "/health")[0] == 503)
time.sleep(5)
subprocess.run(["docker", "compose", "start", "db"], cwd=PROJECT, env=ENV, capture_output=True)
wait_for(lambda: req("GET", "/health")[0] == 200, timeout=30)
tid = submit("After outage", "Back up", "db@example.com")[2]["id"]
wait_for(lambda: status(tid) == "triaged", timeout=30)
check("service recovered by itself and triages again", status(tid) == "triaged")
restarts = subprocess.run("docker inspect -f '{{.RestartCount}}' $(docker compose ps -q api worker)", shell=True,
                          cwd=PROJECT, env=ENV, capture_output=True, text=True).stdout.split()
check("no process restarted during the DB outage", all(r == "0" for r in restarts), restarts)

sys.exit(0 if summary() else 1)
