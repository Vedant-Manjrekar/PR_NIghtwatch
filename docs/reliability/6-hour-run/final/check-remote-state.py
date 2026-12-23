import json, os, urllib.request

root = "/Users/vedantmanjrekar/Documents/pr_nightwatch"
env = {}
with open(root + "/.env.local") as f:
    for line in f:
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'")
token = env.get("GITHUB_TOKEN", "")
owner = env.get("GITHUB_OWNER", "Vedant-Manjrekar")
repo = env.get("GITHUB_REPO", "Task_Flow_API")

def get(path):
    req = urllib.request.Request("https://api.github.com" + path, headers={
        "Accept": "application/vnd.github+json",
        "Authorization": "Bearer " + token,
        "User-Agent": "pr-nightwatch-evidence",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode()), dict(r.headers)

meta, hdrs = get("/repos/" + owner + "/" + repo)
prs, _ = get("/repos/" + owner + "/" + repo + "/pulls?state=all&per_page=100")
out = {
    "repository": owner + "/" + repo,
    "defaultBranch": meta["default_branch"],
    "pushedAt": meta["pushed_at"],
    "updatedAt": meta["updated_at"],
    "rateLimitRemaining": hdrs.get("x-ratelimit-remaining"),
    "openPullRequests": [
        {"number": p["number"], "headSha": p["head"]["sha"], "headRef": p["head"]["ref"], "updatedAt": p["updated_at"], "title": p["title"]}
        for p in prs if p["state"] == "open"
    ],
    "secretsExposed": False,
}
path = root + "/artifacts/six-hour-run/final/remote-demo-repo-state.json"
with open(path, "w") as f:
    f.write(json.dumps(out, indent=2) + "\n")
print(json.dumps(out, indent=2))
