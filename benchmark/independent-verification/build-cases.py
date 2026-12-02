#!/usr/bin/env python3
"""Materialise reviewer-visible case dirs for the #145 experiment (offline, no model calls).
usage: build-cases.py <transport-all-clone-with-fork-remote> <out-dir>
Reviewer-visible: REQUIREMENTS.md, change.diff (assigned slice), old/ (base tree), new/ (head tree).
Evaluator data (ground-truth*.json, reports, git history) is never copied."""
import json, subprocess, sys, os, shutil, hashlib
BASE="6806f07289a5eaffcfe2f7ab9435760c9caa40ca"; HEAD="702e2426a4400489de7b51ae0807b328e42c5bb6"
repo, out = sys.argv[1], sys.argv[2]
bq = os.path.join(os.path.dirname(__file__), "..", "review-quality")
man = json.load(open(os.path.join(bq, "manifest-round2.json")))
req = open(os.path.join(bq, "requirements.txt")).read()
full = subprocess.run(["git","-C",repo,"diff",BASE,HEAD],capture_output=True,text=True,check=True).stdout
assert hashlib.sha256(full.encode()).hexdigest()==man["case"]["frozen_hashes"]["pr_diff_sha256"], "diff hash mismatch"
def file_diff(path):
    return subprocess.run(["git","-C",repo,"diff",BASE,HEAD,"--",path],capture_output=True,text=True,check=True).stdout
def tree(rev, dst):
    os.makedirs(dst, exist_ok=True)
    p = subprocess.Popen(["git","-C",repo,"archive",rev],stdout=subprocess.PIPE)
    subprocess.run(["tar","-x","-C",dst],stdin=p.stdout,check=True); p.wait()
    for n in ("AGENTS.md","CLAUDE.md"):
        f=os.path.join(dst,n)
        if os.path.exists(f): os.remove(f)
for w in man["workloads"]:
    d=os.path.join(out,w["id"]); shutil.rmtree(d,ignore_errors=True); os.makedirs(d)
    if "segment" in w:
        s=w["segment"]; lines=full.split("\n")
        # frozen coordinates are 1-based line numbers of the full pr.diff; keep file header + the slice
        i=[k for k,l in enumerate(lines) if l.startswith("diff --git") and s["file"] in l][0]
        hdr="\n".join(lines[i:i+4]); body="\n".join(lines[s["from"]-1:s["to"]])
        diff=hdr+"\n"+body+"\n"; files=[s["file"]]
    else:
        diff="".join(file_diff(f) for f in w["files"]); files=w["files"]
    open(os.path.join(d,"change.diff"),"w").write(diff)
    open(os.path.join(d,"FILES.txt"),"w").write("\n".join(files)+"\n")
    open(os.path.join(d,"REQUIREMENTS.md"),"w").write(req)
    tree(BASE,os.path.join(d,"old")); tree(HEAD,os.path.join(d,"new"))
    print(w["id"],len(files),"files",len(diff),"bytes diff")
