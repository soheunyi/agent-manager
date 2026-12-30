"""One private server merge pass. No public command or caller-selected SHA."""
import fcntl
import json
import secrets
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pr_review as policy
from pr_approval import REASONS, approval_question, approval_reasons
from pr_integration import MainMoved, failure_detail, integrate
from pr_runtime import request

REPO = policy.REPO
ENDPOINT = f"repos/{REPO}/pulls/"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS server_merges(
        pr INTEGER PRIMARY KEY, head TEXT NOT NULL, owner TEXT NOT NULL,
        nonce TEXT NOT NULL, issued INTEGER NOT NULL, protection TEXT NOT NULL,
        decision TEXT, state TEXT NOT NULL, base TEXT, tree TEXT, detail TEXT)""")
    # The link to Main that each code was issued for. A code without a row was issued before this table existed.
    db.execute("""CREATE TABLE IF NOT EXISTS merge_mains(
        pr INTEGER PRIMARY KEY, nonce TEXT NOT NULL, main TEXT NOT NULL,
        replaces INTEGER NOT NULL, idea_told INTEGER NOT NULL DEFAULT 0, main_told INTEGER NOT NULL DEFAULT 0)""")


def gate(db, actor, n, sha):
    policy._require_writer(db, actor)
    require(not policy.paused_pr(db,n) and not policy.awaiting_publication(db,n)
            and not policy.check_rounds(db,n), "paused or held")
    row = db.execute("""SELECT h.idea FROM heads h JOIN openers o USING(pr)
        JOIN reviews r USING(pr,sha) JOIN review_checks c USING(pr,sha)
        WHERE h.pr=? AND h.sha=? AND h.state='done' AND h.idea=o.idea
        AND o.kind IN ('codex','agy','claude') AND r.result='clean' AND r.routed=1""",(n,sha)).fetchone()
    idea, _ = policy.origin_for(db,n)
    require(row and idea and row[0]==idea and idea not in ("root",actor.workstream), "no reviewed Idea owner")
    return idea


def live_candidate(db, actor, n, sha):
    node = gate(db,actor,n,sha)
    live = policy.api(ENDPOINT+str(n))
    if live["head"]["sha"] != sha or live.get("draft") or live.get("state") != "open":
        db.execute("DELETE FROM server_merges WHERE pr=? AND state NOT IN ('sending','unknown','merged')",(n,))
        raise ValueError("PR changed")
    base = live["base"]["sha"]
    for side in ("base","head"):
        policy.repo_name(live[side]["repo"])
    require(live["base"]["ref"]=="main" and policy.SHA.fullmatch(base)
            and live["head"]["sha"]==sha and policy.merge_candidate(db,live,n), "PR not mergeable")
    return node, base


def main_tip():
    # The merge API merges onto the current main, never onto the PR's base.sha.
    sha = policy.api(f"repos/{REPO}/git/ref/heads/main")["object"]["sha"]
    require(policy.SHA.fullmatch(sha), "invalid main tip")
    return sha


def evidence(db, actor, n, sha):
    policy.check_account()
    node, base = live_candidate(db,actor,n,sha)
    files, _ = policy.comparison_files(base,sha)
    info = policy.review_policy(db, n, policy.classify_files(files))
    policy.verify_review(db,n,sha,base,info["depth"])
    return node, base, ",".join(approval_reasons(files))


def owner(actor, node):
    b = actor.request("owner",idea=node)
    require(b.get("agent") and b.get("threadId") and b.get("idea")==node
            and b.get("workstream")==actor.workstream and type(b.get("generation")) is int
            and b["generation"]>0,"missing live owner")
    return json.dumps([actor.instance,actor.generation,b],sort_keys=True)


def tell(actor, pin, n, sha, text):
    return actor.request("notice",owner=json.loads(pin)[2],pr=n,head=sha,text=text).get("ok") is True


def asked_main(db, row):
    """The saved link to Main that this code was issued for. No row or an empty link proves nothing about Main."""
    return db.execute("SELECT * FROM merge_mains WHERE pr=? AND nonce=?",(row["pr"],row["nonce"])).fetchone()


def ask(db, actor, pin, row):
    """Sends the question to each chat that does not have it yet. True when at least one chat has it: an Idea chat
    that cannot be woken must not keep the server from reading Main."""
    saved=asked_main(db,row)
    if not saved:
        return False
    text=approval_question(row["pr"],row["nonce"],row["protection"].split(","),bool(saved["replaces"]))
    idea,main=bool(saved["idea_told"]),bool(saved["main_told"])
    if not idea:
        idea=tell(actor,pin,row["pr"],row["head"],text)
    if saved["main"] and not main:
        # The server stores this question once for each code, so a retry never repeats it.
        main=actor.request("notice",owner=json.loads(pin)[2],pr=row["pr"],head=row["head"],text=text,
                           main=saved["main"],nonce=row["nonce"]).get("ok") is True
    db.execute("UPDATE merge_mains SET idea_told=?,main_told=? WHERE pr=? AND nonce=?",
               (idea,main,row["pr"],row["nonce"]))
    return idea or main


def answer(db, actor, pin, row):
    """The user's current answer and whether Main needs a new code. The server reads the owning Idea chat and Main,
    and a decline in either wins."""
    saved=asked_main(db,row)
    reply=actor.request("approval",owner=json.loads(pin)[2],pr=row["pr"],nonce=row["nonce"],issued=row["issued"],
                        main=saved["main"] if saved else "")
    if reply.get("decision") not in ("approved","denied"):
        return None,reply.get("renew") is True
    require(reply.get("id") and row["issued"]<=reply["at"]<=int(time.time()*1000),"bad receipt")
    return reply,False


def decide(db, row, reply):
    db.execute("UPDATE server_merges SET decision=?,state=? WHERE pr=?",(json.dumps(reply),reply["decision"],row["pr"]))


def record(db,n):
    return db.execute("SELECT * FROM server_merges WHERE pr=?",(n,)).fetchone()


def declined(db, actor, pin, row):
    """A decline typed after a recorded approval still counts. A chat that can no longer be read changes nothing."""
    reply,_=answer(db,actor,pin,row)
    if not reply or reply["decision"]!="denied":
        return False
    decide(db,row,reply)
    return True


def eligible(db,actor,n,sha):
    row = record(db,n)
    if row and row["state"] in ("sending","unknown","merged"):
        return
    node = gate(db,actor,n,sha)
    # A decline holds for this commit, also after a change of owner or Main. Only a new commit asks again.
    if row and row["head"]==sha and row["state"]=="denied":
        return
    pin = owner(actor,node)
    saved=asked_main(db,row) if row else None
    # Whether a chat may still show an earlier code for this commit.
    replaces=bool(row and row["head"]==sha and row["protection"] and (row["state"]=="waiting" or saved and saved["replaces"]))
    renew=False
    if row and (row["head"],row["owner"])==(sha,pin):
        # A new question reached no chat yet. It needs a new code too when another Main leads now.
        if row["state"]=="waiting" or (row["state"]=="new" and row["protection"]):
            # A question asked under reasons that no longer exist is judged again, unless the user declined it.
            retired=not set(row["protection"].split(","))<=REASONS.keys()
            reply,renew=answer(db,actor,pin,row)
            if reply:
                decide(db,row,reply)
                if reply["decision"]=="denied":
                    return
            elif not retired and not renew and row["state"]=="waiting":
                ask(db,actor,pin,row)
                return
            else:
                renew=renew or not saved
        elif row["decision"] and declined(db,actor,pin,row):
            return
    node,base,protection=evidence(db,actor,n,sha)
    if renew or not row or (row["head"],row["owner"],row["protection"])!=(sha,pin,protection):
        nonce=secrets.token_hex(8)
        # Name the Main before anyone sees the code, so a Main that takes over later can never answer it.
        main=actor.request("owner",idea=node,main=True).get("main") if protection else None
        db.execute("INSERT OR REPLACE INTO merge_mains(pr,nonce,main,replaces) VALUES(?,?,?,?)",(n,nonce,main or "",replaces))
        db.execute("INSERT OR REPLACE INTO server_merges(pr,head,owner,nonce,issued,protection,state) VALUES(?,?,?,?,?,?,?)",
                   (n,sha,pin,nonce,int(time.time()*1000),protection,"new"))
    row=record(db,n)
    if protection and not row["decision"]:
        if ask(db,actor,pin,row):
            db.execute("UPDATE server_merges SET state='waiting' WHERE pr=?",(n,))
        return
    # Integration tests the merge onto this tip; send() merges only while main is still here.
    # A failure is remembered per tested tip, not per the PR's lagging base.sha.
    tip=main_tip()
    if row["state"]=="failed" and row["base"]==tip:
        return
    db.execute("UPDATE server_merges SET state='checking',base=?,detail=NULL WHERE pr=?",(tip,n))
    return node,tip,pin,protection,base,row["nonce"]


def send(db, actor, n, sha, ticket, tree):
    node,tip,pin,protection,base,nonce=ticket
    row=record(db,n)
    require(row and row["nonce"]==nonce and row["state"]=="checking" and row["base"]==tip
            and row["head"]==sha and row["owner"]==pin and (not protection or
            json.loads(row["decision"])["decision"]=="approved"),"stale claim")
    require(evidence(db,actor,n,sha)==(node,base,protection),"review or comparison changed")
    require(live_candidate(db,actor,n,sha)==(node,base) and owner(actor,node)==pin,"candidate changed")
    if main_tip()!=tip:
        raise MainMoved("main moved after integration")
    if row["decision"] and declined(db,actor,pin,row):
        return
    # Autocommit the intent while holding the same lock as pause and review.
    # A lost reply or process death must never issue a second PUT.
    db.execute("UPDATE server_merges SET state='sending',tree=? WHERE pr=?",(tree,n))
    try:
        result=json.loads(policy.gh("api","--hostname","github.com","--method","PUT",ENDPOINT+str(n)+"/merge",
                         "--input","-",body=json.dumps(dict(sha=sha,merge_method="merge"))))
        require(result.get("merged") is True and policy.SHA.fullmatch(result["sha"]),"no merge receipt")
        commit=policy.api(f"repos/{REPO}/git/commits/{result['sha']}")
        require([p["sha"] for p in commit["parents"]]==[tip,sha] and commit["tree"]["sha"]==tree,
                "unexpected merge parents or tree")
    except Exception:
        db.execute("UPDATE server_merges SET state='unknown' WHERE pr=?",(n,))
        tell(actor,pin,n,sha,"병합 결과를 확인할 수 없습니다. 재시도 전에 GitHub의 상태와 병합 커밋을 확인하세요.")
        raise
    db.execute("UPDATE server_merges SET state='merged',detail=? WHERE pr=?",(result["sha"],n))
    tell(actor,pin,n,sha,"main 병합 완료 "+result["sha"])


def descends(commits, sha, start):
    """Whether main reached start from sha. Follows first parents, and a commit missing from the list proves nothing."""
    seen=set()
    while start!=sha:
        if start in seen or start not in commits:
            return False
        seen.add(start)
        start=commits[start]["parents"][0]["sha"]
    return True


def tested(commit, row):
    """The two-parent commit matches what the server tested for this row."""
    return ([p["sha"] for p in commit["parents"]]==[row["base"],row["head"]]
            and commit["tree"]["sha"]==row["tree"])


def landed(row, merges):
    """The merge commit of an interrupted write, or None unless GitHub shows it merged and its result was tested."""
    live=policy.api(ENDPOINT+str(row["pr"]))
    sha=live.get("merge_commit_sha")
    if live.get("merged") is not True or live["base"]["ref"]!="main" or live["head"]["sha"]!=row["head"] \
            or not policy.SHA.fullmatch(sha or ""):
        return None
    commit=policy.api(f"repos/{REPO}/git/commits/{sha}")
    if [p["sha"] for p in commit["parents"]][1:]!=[row["head"]]:
        return None
    if tested(commit,row):
        return sha
    # It landed on a main that was not tested with it. A later server merge tested its own base in full,
    # so that is enough once this commit is part of that base.
    later=policy.api(f"repos/{REPO}/compare/{sha}...main")
    if later["status"]!="ahead":
        return None
    commits={c["sha"]:dict(parents=c["parents"],tree=c["commit"]["tree"]) for c in later["commits"]}
    for merge in merges:
        found=commits.get(merge["detail"])
        if found and tested(found,merge) and descends(commits,sha,merge["base"]):
            return sha
    return None


def settle(actor):
    """Only reads GitHub, without the review lock. Leaves a row alone unless the evidence is complete."""
    with policy.ledger() as db:
        policy._require_writer(db,actor)
        pending=db.execute("SELECT * FROM server_merges WHERE state IN ('sending','unknown') ORDER BY pr").fetchall()
        merges=db.execute("SELECT * FROM server_merges WHERE state='merged'").fetchall()
    for row in pending:
        n=row["pr"]
        try:
            sha=landed(row,merges)
            if not sha:
                continue
            # merge.lock keeps other passes out, so a "sending" row here belongs to a process that died.
            with policy.ledger() as db:
                policy._require_writer(db,actor)
                now=record(db,n)
                if now and tuple(now)==tuple(row):
                    db.execute("UPDATE server_merges SET state='merged',detail=? WHERE pr=?",(sha,n))
                    tell(actor,row["owner"],n,row["head"],"main 병합 완료 "+sha)
        except (ValueError,KeyError,TypeError,IndexError,OSError,policy.subprocess.SubprocessError) as err:
            print(f"Merge still unconfirmed #{n}: {type(err).__name__}",file=sys.stderr)


def run(actor):
    # Stay out of the ordinary review lock during all builds and tests.
    with (policy.ROOT/"reviews"/"merge.lock").open("a") as lock:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            return
        with policy.ledger() as db:
            policy._require_writer(db,actor)
            schema(db)
            inventory=json.loads(db.execute("SELECT snapshot FROM review_inventory WHERE repo=?",(REPO,)).fetchone()[0])
            require(inventory["known"] and inventory["status"]=="ok","missing inventory")
            ready=[(int(k),v["sha"]) for k,v in inventory["inventory"].items() if not v["draft"]]
        settle(actor)
        for n,sha in sorted(ready):
            try:
                with policy.ledger() as db:
                    ticket=eligible(db,actor,n,sha)
                if not ticket:
                    continue
                try:
                    tree=integrate(n,ticket[1],sha)
                except MainMoved:
                    # Another merge landed first. Test again on the new main next pass.
                    print(f"Merge deferred #{n}: main moved",file=sys.stderr)
                    continue
                except Exception as err:
                    # Keep the latest diagnostic on the existing PR/head/base row.
                    # A diagnostic failure must still take the failed path.
                    try:
                        detail = failure_detail(err)
                    except Exception:
                        detail = "integration error"
                    with policy.ledger() as db:
                        policy._require_writer(db,actor)
                        if db.execute("UPDATE server_merges SET state='failed',detail=? WHERE pr=? AND nonce=?",
                                      (detail,n,ticket[-1])).rowcount:
                            tell(actor,ticket[2],n,sha,"통합 검사가 실패했습니다. 변경 사항을 확인하고 수정하거나 같은 커밋에 merge-request로 재검사를 요청하세요.")
                    continue
                with policy.ledger() as db:
                    send(db,actor,n,sha,ticket,tree)
            except (ValueError,KeyError,TypeError,OSError,policy.subprocess.SubprocessError) as err:
                print(f"Merge deferred #{n}: {type(err).__name__}",file=sys.stderr)


if __name__=="__main__":
    binding=json.loads(sys.stdin.readline())
    run(policy._ReviewRuntime(binding["instance"],binding["workstream"],binding["generation"],request))
