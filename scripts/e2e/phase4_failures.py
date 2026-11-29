"""Phase 4: failure paths that phase 2 doesn't reach: a call that really exceeds the timeout,
an exhausted attempt budget (failed + requeue), a lease too short for the work (repeated releases
stopped by the attempt budget), and a long chaotic run mixing every failure type."""
import sys
import time

from harness import ENV, check, compose, req, reset, section, sql, stack, submit, summary, ticket, wait_for

# Breaker effectively off unless a scenario needs it, so per-ticket behaviour is visible.
BASE = {"WORKER_POLL_INTERVAL_MS": "200", "BREAKER_FAILURE_THRESHOLD": "1000"}


def workers(**overrides):
    env = dict(ENV, **BASE)
    env.update({k: str(v) for k, v in overrides.items()})
    compose("up", "-d", "--wait", "worker", env=env)


def status(tid):
    return sql(f"select status from tickets where id='{tid}'")


def reasons(tid):
    return [e["reason"] for e in req("GET", f"/v1/tickets/{tid}/events", key=True)[2]["data"]]


stack(SUBMIT_RATE_LIMIT_PER_MINUTE=100000)

# --------------------------------------------------------------------------------------------
section("A model call that really exceeds LLM_TIMEOUT_MS is aborted and recorded as a timeout")
reset()
workers(FAKE_MODE="none", FAKE_LATENCY_MS=8000, LLM_TIMEOUT_MS=2000, LEASE_SECONDS=10, BACKOFF_BASE_MS=60000)
tid = submit("Slow model", "The provider takes far too long", "slow@example.com")[2]["id"]
row = wait_for(lambda: sql(f"select outcome || '|' || latency_ms from llm_calls where ticket_id='{tid}' limit 1"), timeout=20)
outcome, latency = (row or "|0").split("|")
check("call recorded with outcome 'timeout' (not provider_error)", outcome == "timeout", row)
check("aborted at ~2 s, not left running for 8 s", 1500 <= int(latency) <= 4000, f"{latency} ms")
wait_for(lambda: "timeout" in reasons(tid), timeout=10)
check("ticket released for a later retry (event reason 'timeout')", "timeout" in reasons(tid), reasons(tid))
check("ticket queued, lease cleared, no result", sql(f"select status || ',' || (lock_token is null) from tickets where id='{tid}'") == "queued,true"
      and sql(f"select count(*) from triage_results where ticket_id='{tid}'") == "0")

# --------------------------------------------------------------------------------------------
section("Attempt budget used up -> failed; requeue from failed -> triaged")
reset()
workers(FAKE_MODE="outage", MAX_ATTEMPTS=3, BACKOFF_BASE_MS=300, BACKOFF_CAP_MS=2000, FAKE_LATENCY_MS=50)
tid = submit("Doomed", "Provider keeps failing", "doomed@example.com")[2]["id"]
wait_for(lambda: status(tid) == "failed", timeout=30)
t = ticket(tid)
check("ticket ends in failed", t["status"] == "failed", t["status"])
check("after exactly MAX_ATTEMPTS (3) attempts", t["attempts"] == 3, t["attempts"])
check("last_error explains why", "provider_error" in (t["lastError"] or ""), t["lastError"])
check("event reason max_attempts", reasons(tid)[-1] == "max_attempts", reasons(tid)[-3:])
check("3 failed provider calls logged, no result stored",
      sql(f"select count(*) from llm_calls where ticket_id='{tid}' and outcome='provider_error'") == "3"
      and sql(f"select count(*) from triage_results where ticket_id='{tid}'") == "0")
workers(FAKE_MODE="none", FAKE_LATENCY_MS=50)
s, _, _ = req("POST", f"/v1/tickets/{tid}/requeue", key=True)
check("requeue a failed ticket -> 202", s == 202, s)
wait_for(lambda: status(tid) == "triaged", timeout=20)
check("triaged after the provider recovers", status(tid) == "triaged", status(tid))

# --------------------------------------------------------------------------------------------
section("Lease too short for the work -> released each time -> stopped by the attempt budget")
reset()
# Each call takes 1.5 s; after one invalid answer only ~3.5 s of the 5 s lease is left, which is less
# than a call (2 s timeout) plus the 2 s commit margin, so the worker releases instead of retrying.
workers(FAKE_MODE="malformed", FAKE_LATENCY_MS=1500, LLM_TIMEOUT_MS=2000, LEASE_SECONDS=5, MAX_ATTEMPTS=3)
tid = submit("Never fits", "Bad answers and a tight lease", "tight@example.com")[2]["id"]
wait_for(lambda: status(tid) == "failed", timeout=60)
r = reasons(tid)
check("released for lease budget instead of overrunning the lease", "lease_budget_exhausted" in r, r)
check("does not loop forever: ends failed by the attempt budget", status(tid) == "failed" and r[-1] == "max_attempts", r[-3:])
check("never claimed more than MAX_ATTEMPTS + 1 times", r.count("claimed") <= 4, r.count("claimed"))

# --------------------------------------------------------------------------------------------
section("Chaos: 40 tickets, half of all calls fail in random ways -> every ticket reaches a final state")
reset()
workers(FAKE_MODE="flaky", FAKE_FAIL_RATE=0.5, FAKE_LATENCY_MS=50, MAX_ATTEMPTS=8,
        BACKOFF_BASE_MS=300, BACKOFF_CAP_MS=3000, WORKER_CONCURRENCY=4)
ids = [submit(f"Chaos {i}", f"Random failure test {i}", f"chaos{i % 5}@example.com")[2]["id"] for i in range(40)]
done = wait_for(lambda: sql("select count(*) from tickets where status in ('queued','processing')") == "0", timeout=180, every=1)
by_status = dict(line.split("|") for line in sql(
    "select status || '|' || n from (select status, count(*) n from tickets group by status) x").split())
outcomes = set(sql("select distinct outcome from llm_calls where purpose='triage'").split())
check("no ticket left queued or processing", done, by_status)
check("every failure type actually happened", {"timeout", "rate_limited", "provider_error", "invalid_output"} <= outcomes, outcomes)
check("every triaged ticket has exactly one result",
      sql("select count(*) from tickets t left join triage_results r on r.ticket_id=t.id where t.status='triaged' and r.ticket_id is null") == "0")
check("no result for needs_review / failed tickets",
      sql("select count(*) from triage_results r join tickets t on t.id=r.ticket_id where t.status<>'triaged'") == "0")
check("no lease left behind", sql("select count(*) from tickets where lock_token is not null or locked_until is not null") == "0")
check("most tickets still triaged despite 50% failures", int(by_status.get("triaged", 0)) >= 30, by_status)
print(f"     final states: {by_status}; call outcomes seen: {sorted(outcomes)}")

section("Restore the default stack")
compose("up", "-d", "--wait", "api", "worker")
check("default stack healthy", req("GET", "/health")[0] == 200)

sys.exit(0 if summary() else 1)
