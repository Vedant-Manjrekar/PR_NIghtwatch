# Accidental pre-start runner execution (unplanned)

- When: 2026-12-22T07:14:21Z (from runner log timestamps)
- Cause: agent invoked `bash artifacts/six-hour-run/start-runner.sh --help` to verify script; script ignores args and execs `caffeinate -dimsu npm run runner`, which started a real runner.
- Instance: `pr-nightwatch-20948-2e3c357b-66b4-42bd-b278-d2d09dd5a15e` (PID 20948 / runner process, as seen in logs/ps)
- Observed: runner started, enqueued+claimed PR #4 job (jobId=1, headSha 1f8da9cd...), cycle completed, then `runner.job_failed` (status failed). Runner exited shortly after; port 3117 not listening, no runner processes remain.
- No cleanup/repair performed on DB or logs. Original log preserved in place; copy saved here.
- This is NOT the authorized six-hour test start. Six-hour test start recorded separately.
