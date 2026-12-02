#!/usr/bin/env python3
"""One reviewer session. usage: run-session.py <arm-id> <engine:opencode|codex> <model> <static|active> <W#> <cases-dir> <out-dir> [timeout-s]
Copies the reviewer-visible case into a fresh run dir (isolated, no git, no evaluator data), runs ONE native session
under sandbox-exec, stores raw JSONL + parsed result + timing. No retries."""
import sys, os, json, shutil, subprocess, time, re
arm, engine, model, mode, wl, cases, out = sys.argv[1:8]
timeout = int(sys.argv[8]) if len(sys.argv) > 8 else 900
here = os.path.dirname(os.path.abspath(__file__))
run = os.path.join(out, f"{arm}-{wl}"); shutil.rmtree(run, ignore_errors=True)
work = os.path.join(run, "work"); shutil.copytree(os.path.join(cases, wl), work)
prompt = open(os.path.join(here, "prompt-static.md")).read()
if mode == "active": prompt += open(os.path.join(here, "prompt-active-addendum.md")).read()
perm = [("edit",), ("webfetch",), ("websearch",), ("subagent",), ("execute",)] + ([("shell",)] if mode == "static" else [])
open(os.path.join(work, "opencode.json"), "w").write(json.dumps({"permissions": [{"action": a[0], "resource": "*", "effect": "deny"} for a in perm]}))
prof = os.path.join(here, "profile.sb")
if engine == "opencode":
    cmd = ["sandbox-exec", "-f", prof, "opencode", "run", "-m", model, "--format", "json", "--archived", "--title", f"{arm}-{wl}", prompt]
elif engine == "claude":
    tl = "Read,Grep,Glob" if mode == "static" else "Read,Grep,Glob,Bash,Write"
    cmd = ["command_claude", "-p", "--model", model, "--tools", tl, "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--permission-mode", "dontAsk", "--allowedTools", tl, "--output-format", "stream-json", "--verbose", prompt]
    cmd[0] = shutil.which("claude") or "claude"
    if mode == "active": cmd = ["sandbox-exec", "-f", prof] + cmd
else:
    sb = "read-only" if mode == "static" else "workspace-write"
    cmd = ["codex", "exec", "--json", "--skip-git-repo-check", "-s", sb, "-C", work] + (["-m", model] if model != "default" else []) + [prompt]
    if mode == "active": cmd = ["sandbox-exec", "-f", prof] + cmd
t0 = time.time(); status = "ok"
try:
    p = subprocess.run(cmd, cwd=work, capture_output=True, text=True, timeout=timeout)
    raw, err, rc = p.stdout, p.stderr, p.returncode
except subprocess.TimeoutExpired as e:
    raw, err, rc, status = (e.stdout or b"").decode() if isinstance(e.stdout, bytes) else (e.stdout or ""), "timeout", -1, "timeout"
wall = time.time() - t0
open(os.path.join(run, "raw.jsonl"), "w").write(raw); open(os.path.join(run, "stderr.txt"), "w").write(err[-4000:])
texts, tools, tokens = [], {}, {"input": 0, "output": 0}
for l in raw.splitlines():
    try: j = json.loads(l)
    except: continue
    if engine == "opencode":
        part = j.get("part", {})
        if j.get("type") == "text": texts.append(part.get("text", ""))
        if j.get("type") == "tool_use": tools[part.get("tool")] = tools.get(part.get("tool"), 0) + 1
        if j.get("type") == "step_finish":
            t = part.get("tokens", {}); tokens["input"] += t.get("input", 0); tokens["output"] += t.get("output", 0)
    elif engine == "claude":
        if j.get("type") == "assistant":
            for c in j.get("message", {}).get("content", []):
                if c.get("type") == "text": texts.append(c["text"])
                if c.get("type") == "tool_use": tools[c["name"]] = tools.get(c["name"], 0) + 1
        if j.get("type") == "result":
            u = j.get("usage", {}); tokens["input"] += u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0); tokens["output"] += u.get("output_tokens", 0); tokens["cost_usd_nominal"] = j.get("total_cost_usd")
    else:
        it = j.get("item", {})
        if j.get("type") == "item.completed":
            if it.get("type") == "agent_message": texts.append(it.get("text", ""))
            elif it.get("type") in ("command_execution", "file_change", "mcp_tool_call"): tools[it["type"]] = tools.get(it["type"], 0) + 1
        if j.get("type") == "turn.completed":
            u = j.get("usage", {}); tokens["input"] += u.get("input_tokens", 0); tokens["output"] += u.get("output_tokens", 0)
final = texts[-1] if texts else ""
parsed = None
m = re.search(r"\{.*\}", final, re.S)
if m:
    try: parsed = json.loads(m.group(0))
    except Exception: parsed = None
if parsed is None and status == "ok": status = "unparseable" if final else "no_output"
res = {"arm": arm, "engine": engine, "model": model, "mode": mode, "workload": wl, "status": status, "rc": rc, "wall_s": round(wall, 1), "tools": tools, "tokens": tokens, "result": parsed, "final_text_if_unparsed": None if parsed else final[:3000]}
json.dump(res, open(os.path.join(run, "result.json"), "w"), indent=1)
print(json.dumps({k: res[k] for k in ("arm", "workload", "status", "wall_s", "tools", "tokens")}), "verdict=", (parsed or {}).get("verdict"), "findings=", len((parsed or {}).get("findings", [])))
