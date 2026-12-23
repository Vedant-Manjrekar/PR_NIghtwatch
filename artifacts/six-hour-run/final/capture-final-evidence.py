import datetime, hashlib, json, os, shutil, sqlite3, subprocess

root = "/Users/vedantmanjrekar/Documents/pr_nightwatch"
final = root + "/artifacts/six-hour-run/final"
os.makedirs(final, exist_ok=True)
ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

# Preserve copies only; originals stay in place untouched.
originals = [
    "data/pr_nightwatch.db",
    "data/pr_nightwatch.db-wal",
    "data/pr_nightwatch.db-shm",
    "data/logs/runner.jsonl",
    ".omega/workflow-runs.json",
]
for i in range(1, 6):
    p = "data/logs/runner.jsonl." + str(i)
    if os.path.exists(root + "/" + p):
        originals.append(p)

files = {}
for rel in originals:
    src = root + "/" + rel
    if not os.path.exists(src):
        continue
    dst = final + "/" + os.path.basename(rel) + ".final-copy"
    shutil.copy2(src, dst)
    h = hashlib.sha256()
    with open(src, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    files[rel] = {"bytes": os.path.getsize(src), "sha256": h.hexdigest(), "copy": os.path.relpath(dst, root)}

db = sqlite3.connect("file:" + root + "/data/pr_nightwatch.db?mode=ro", uri=True)
db.row_factory = sqlite3.Row
tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
counts = {t: db.execute('SELECT count(*) FROM "' + t + '"').fetchone()[0] for t in tables}

def rows(sql):
    return [dict(r) for r in db.execute(sql)]

out = {
    "capturedAtUtc": ts,
    "phase": "final-post-shutdown",
    "readOnly": True,
    "database": {
        "path": "data/pr_nightwatch.db",
        "tableCounts": counts,
        "pullRequests": rows("SELECT pr_number,head_sha,state,title FROM pull_requests ORDER BY pr_number"),
        "runnerJobs": rows("SELECT * FROM runner_jobs ORDER BY id"),
        "pushApprovalDecisions": rows("SELECT decision,count(*) AS n FROM push_approvals GROUP BY decision"),
        "pushIntents": rows("SELECT * FROM push_intents"),
        "pushExecutions": rows("SELECT id,pr_number,autonomous,status,created_at FROM push_executions ORDER BY id"),
        "orchestrationRuns": rows("SELECT id,pr_number,status,omega_status,current_stage,approval_decision,omega_run_id,reconciliation_count,started_at,last_transition_at FROM orchestration_runs ORDER BY id"),
        "orchestrationRunEvents": rows("SELECT id,event_type,stage,from_status,to_status,message,created_at FROM orchestration_run_events WHERE omega_run_id='workflow_run_cdd24baf-c4d3-4317-856f-7a34a93b5d6d' ORDER BY id"),
        "reconciliationLeases": rows("SELECT * FROM orchestration_reconciliation_leases"),
    },
    "preservedFiles": files,
    "runnerLogEventCounts": dict(db.execute("SELECT 1").fetchone()) if False else None,
}
path = final + "/final-evidence-" + ts.replace(":", "-") + ".json"
with open(path, "w") as f:
    f.write(json.dumps(out, indent=2) + "\n")
print(path)
print(json.dumps({"tableCounts": counts, "files": {k: v["bytes"] for k, v in files.items()}}, indent=2))
