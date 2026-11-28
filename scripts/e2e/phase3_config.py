"""Phase 3: startup config validation, submit rate limiting, and (opt-in, needs internet:
E2E_REAL_PROVIDERS=1) the real Anthropic and Voyage error paths with deliberately invalid keys.
Ends by restoring the default stack."""
import os
import subprocess
import sys
import time

from harness import ENV, PROJECT, check, req, section, sql, submit, summary, wait_for


def run_once(service, **env):
    """Starts a one-off container with extra env; returns (exit code, combined output)."""
    args = ["docker", "compose", "run", "--rm", "--no-deps"]
    for k, v in env.items():
        args += ["-e", f"{k}={v}"]
    args += [service, "node", "-e", "import('./dist/config.js').then(() => console.log('CONFIG_OK'))"]
    out = subprocess.run(args, cwd=PROJECT, env=ENV, capture_output=True, text=True, timeout=120)
    return out.returncode, out.stdout + out.stderr


section("Bad configuration stops the process at startup with a clear message")
code, out = run_once("worker")
check("defaults are valid", code == 0 and "CONFIG_OK" in out, out[-300:])
for name, env, expect in [
    ("lease shorter than one LLM call", {"LEASE_SECONDS": "10"}, "LEASE_SECONDS"),
    ("anthropic without a key", {"LLM_PROVIDER": "anthropic", "ANTHROPIC_API_KEY": ""}, "ANTHROPIC_API_KEY"),
    ("voyage without a key", {"EMBEDDINGS_PROVIDER": "voyage", "VOYAGE_API_KEY": ""}, "VOYAGE_API_KEY"),
    ("API key too short", {"API_KEY": "short"}, "API_KEY"),
    ("unknown provider", {"LLM_PROVIDER": "gpt"}, "LLM_PROVIDER"),
    ("bad DATABASE_URL", {"DATABASE_URL": "not-a-url"}, "DATABASE_URL"),
    ("unknown FAKE_MODE", {"FAKE_MODE": "chaos"}, "FAKE_MODE"),
    ("negative concurrency", {"WORKER_CONCURRENCY": "-1"}, "WORKER_CONCURRENCY"),
    ("threshold above 1", {"DUPLICATE_SIMILARITY_THRESHOLD": "1.5"}, "DUPLICATE_SIMILARITY_THRESHOLD"),
]:
    code, out = run_once("worker", **env)
    check(f"{name} -> refuses to start", code != 0 and expect in out and "CONFIG_OK" not in out, out[-200:])

section("Submission rate limit (limit 5/min)")
subprocess.run(["docker", "compose", "up", "-d", "--wait", "api"], cwd=PROJECT,
               env=dict(ENV, SUBMIT_RATE_LIMIT_PER_MINUTE="5"), capture_output=True, check=True)
codes = [submit(f"RL {i}", "x", "rate@example.com")[0] for i in range(5)]
s, h, b = submit("RL 6", "x", "rate@example.com")
check("first 5 accepted", codes == [202] * 5, codes)
check("6th -> 429 RATE_LIMITED", s == 429 and b["error"]["code"] == "RATE_LIMITED", (s, b))
check("429 carries Retry-After", int(h.get("retry-after", "0")) > 0, h.get("retry-after"))
check("429 carries standard RateLimit headers", "ratelimit" in h or "ratelimit-policy" in h, [k for k in h if "rate" in k])
check("reads are not rate limited", all(req("GET", "/v1/tickets", key=True)[0] == 200 for _ in range(10)))
check("spoofed X-Forwarded-For does NOT bypass the limit (no trusted proxy)",
      submit("RL 7", "x", "rate@example.com", headers={"X-Forwarded-For": "203.0.113.9"})[0] == 429)

if os.environ.get("E2E_REAL_PROVIDERS") == "1":
    section("Real Anthropic API with an invalid key -> tickets wait, not fail")
    sql("truncate ticket_events, llm_calls, triage_results, triage_cache, tickets cascade")
    subprocess.run(["docker", "compose", "up", "-d", "--wait", "worker"], cwd=PROJECT, capture_output=True, check=True,
                   env=dict(ENV, LLM_PROVIDER="anthropic", ANTHROPIC_API_KEY="sk-ant-invalid-key-for-testing",
                            BREAKER_FAILURE_THRESHOLD="2", BREAKER_COOLDOWN_MS="60000", BACKOFF_BASE_MS="60000"))
    subprocess.run(["docker", "compose", "up", "-d", "--wait", "api"], cwd=PROJECT, env=ENV, capture_output=True, check=True)
    ids = [submit(f"Real API {i}", "Checkout fails with error 500", "real@example.com")[2]["id"] for i in range(6)]
    wait_for(lambda: sql("select count(*) from llm_calls") not in ("", "0"), timeout=30)
    time.sleep(5)
    err = sql("select outcome || ' | ' || left(error, 70) from llm_calls order by id limit 1")
    check("the real API answered 401 and it was logged", "401" in err, err)
    check("classified as provider_error (account problem), not permanent", err.startswith("provider_error"), err)
    check("no ticket marked failed", sql("select count(*) from tickets where status='failed'") == "0",
          sql("select status, count(*) from tickets group by 1"))
    check("breaker stopped further calls (<= threshold + in-flight)", int(sql("select count(*) from llm_calls")) <= 6,
          sql("select count(*) from llm_calls"))

    section("Real Voyage API with an invalid key -> duplicate check skipped, triage unaffected")
    sql("truncate ticket_events, llm_calls, triage_results, triage_cache, tickets cascade")
    subprocess.run(["docker", "compose", "up", "-d", "--wait", "worker"], cwd=PROJECT, capture_output=True, check=True,
                   env=dict(ENV, EMBEDDINGS_PROVIDER="voyage", VOYAGE_API_KEY="pa-invalid-key-for-testing"))
    tid = submit("Voyage test", "Refund for order 9", "voyage@example.com")[2]["id"]
    wait_for(lambda: sql(f"select status from tickets where id='{tid}'") == "triaged", timeout=60)
    check("ticket triaged although embedding failed", sql(f"select status from tickets where id='{tid}'") == "triaged")
    emb = sql("select outcome || ' | ' || model || ' | ' || coalesce(error,'') from llm_calls where purpose='embedding'")
    check("embedding failure logged against voyage-4-lite", "voyage-4-lite" in emb and "ok" not in emb.split(" | ")[0], emb)
    check("no embedding stored", sql(f"select embedding is null from tickets where id='{tid}'") == "t")
else:
    section("Real-provider error paths: skipped (set E2E_REAL_PROVIDERS=1 to run them)")

section("Restore the default stack")
subprocess.run(["docker", "compose", "up", "-d", "--wait"], cwd=PROJECT, env=ENV, capture_output=True, check=True)
check("default stack healthy again", req("GET", "/health")[0] == 200)

sys.exit(0 if summary() else 1)
