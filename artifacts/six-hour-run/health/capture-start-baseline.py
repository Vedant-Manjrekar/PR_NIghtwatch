import json, sqlite3, subprocess, os, datetime

root = "/Users/vedantmanjrekar/Documents/pr_nightwatch"
ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
db = sqlite3.connect("file:" + root + "/data/pr_nightwatch.db?mode=ro", uri=True)
tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
counts = {t: db.execute('SELECT count(*) FROM "' + t + '"').fetchone()[0] for t in tables}
prs = [dict(zip(["pr_number", "head_sha", "state"], r)) for r in db.execute("SELECT pr_number,head_sha,state FROM pull_requests ORDER BY pr_number")]
approvals = dict(db.execute("SELECT decision,count(*) FROM push_approvals GROUP BY decision").fetchall())
jobs = [dict(zip(["id", "pr_number", "head_sha", "status", "attempts", "max_attempts", "last_error"], r)) for r in db.execute("SELECT id,pr_number,head_sha,status,attempts,max_attempts,last_error FROM runner_jobs ORDER BY id")]
next_health = json.loads(subprocess.check_output(["curl", "-fsS", "--max-time", "5", "http://localhost:3000/api/health"]))
out = {
    "capturedAtUtc": ts,
    "phase": "authorized-start-baseline",
    "readOnly": True,
    "nextApiHealth": next_health,
    "database": {
        "path": "data/pr_nightwatch.db",
        "tableCounts": counts,
        "pullRequests": prs,
        "pushApprovalDecisions": approvals,
        "runnerJobs": jobs,
    },
    "files": {p: os.path.getsize(root + "/" + p) for p in ["data/pr_nightwatch.db", "data/pr_nightwatch.db-wal", "data/pr_nightwatch.db-shm"] if os.path.exists(root + "/" + p)},
    "runnerHealthPort3117Listening": False,
}
path = root + "/artifacts/six-hour-run/baseline/baseline-start-" + ts.replace(":", "-") + ".json"
with open(path, "w") as f:
    f.write(json.dumps(out, indent=2) + "\n")
print(path)
print(json.dumps(out, indent=2))
