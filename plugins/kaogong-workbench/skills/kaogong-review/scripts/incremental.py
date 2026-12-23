"""Prepare bounded review batches and acknowledge them only after knowledge is saved."""

import argparse
from collections import defaultdict
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import uuid

import review


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def fingerprint(value):
    return hashlib.sha256(compact(value).encode("utf-8")).hexdigest()


def read_knowledge(path):
    if not path.exists():
        return {"schemaVersion": 1, "topics": []}
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if value.get("schemaVersion") != 1 or not isinstance(value.get("topics"), list):
        raise ValueError("知识档案格式无效。")
    review.select_topics(value["topics"], None)
    return value


def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else ""


def connect(records):
    records.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(records / "review-index.sqlite3", timeout=15)
    db.row_factory = sqlite3.Row
    db.executescript("""
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS evidence (
            ref TEXT PRIMARY KEY, digest TEXT NOT NULL, reviewed_digest TEXT,
            paper TEXT NOT NULL, module TEXT NOT NULL, number INTEGER NOT NULL,
            status TEXT NOT NULL, submitted TEXT NOT NULL, priority INTEGER NOT NULL,
            payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS review_order ON evidence(priority DESC, submitted DESC, ref);
        CREATE TABLE IF NOT EXISTS batches (
            id TEXT PRIMARY KEY, knowledge_hash TEXT NOT NULL, items TEXT NOT NULL
        );
    """)
    return db


def sync(db, records):
    paths = [records / name for name in ("attempts.json", "reported-evidence.json")]
    stamps = []
    for path in paths:
        stat = path.stat() if path.exists() else None
        stamps.append([path.name, stat.st_mtime_ns, stat.st_size] if stat else [path.name, None])
    signature = compact(stamps)
    previous = db.execute("SELECT value FROM metadata WHERE key='sources'").fetchone()
    if previous and previous[0] == signature:
        return []
    attempts, warnings = review.read_attempts([(paths[0], True)], paths[1])
    questions = review.collect_questions(attempts)
    wrong_ids = {q["questionId"] for q in questions if q["status"] in review.WRONG_STATUSES}
    with db:
        db.execute("CREATE TEMP TABLE IF NOT EXISTS current_refs (ref TEXT PRIMARY KEY)")
        db.execute("DELETE FROM current_refs")
        for item in questions:
            priority = 3 if item["reflection"] or item["cause"] or item.get("guessed") else 2 if item["status"] in review.WRONG_STATUSES else 0
            # Correct reattempts remain useful evidence of improvement.
            if not priority and item["status"] == "correct":
                priority = 2 if item["questionId"] in wrong_ids else 1
            db.execute("""
                INSERT INTO evidence(ref,digest,paper,module,number,status,submitted,priority,payload)
                VALUES(?,?,?,?,?,?,?,?,?)
                ON CONFLICT(ref) DO UPDATE SET digest=excluded.digest,paper=excluded.paper,
                    module=excluded.module,number=excluded.number,status=excluded.status,
                    submitted=excluded.submitted,priority=excluded.priority,payload=excluded.payload
            """, (item["ref"], fingerprint(item), item["paperId"], item["module"], item["number"],
                  item["status"], item["submittedAt"], priority, compact(item)))
            db.execute("INSERT INTO current_refs VALUES(?)", (item["ref"],))
        db.execute("DELETE FROM evidence WHERE ref NOT IN (SELECT ref FROM current_refs)")
        db.execute("INSERT OR REPLACE INTO metadata VALUES('sources',?)", (signature,))
    return warnings


def where_clause(args):
    terms, values = ["(reviewed_digest IS NULL OR digest != reviewed_digest)", "priority >= 2"], []
    for column, value in (("paper", args.paper), ("module", args.module)):
        if value:
            terms.append(f"instr({column},?) > 0")
            values.append(value)
    if args.question:
        terms.append("number=?")
        values.append(args.question)
    return " AND ".join(terms), values


def prepare(db, records, args, warnings):
    knowledge_path = args.knowledge or records / "knowledge.json"
    knowledge = read_knowledge(knowledge_path)
    if args.topic:
        found = review.select_topics(knowledge["topics"], args.topic)
        return {"topics": [{
            "id": item["id"], "title": item["title"], "status": item.get("status"),
            "summary": item.get("summary", "")[:400],
            "nextPractice": item.get("nextPractice", "")[:600],
            "evidenceCount": len(item.get("evidence", [])),
            "sources": item.get("sources", [])[:3],
        } for item in found[:3]], "matched": len(found), "note": "按指定分支检索，未改变复盘进度。"}
    if args.details:
        entries = []
        for ref in args.details:
            row = db.execute("SELECT payload FROM evidence WHERE ref=?", (ref,)).fetchone()
            if row:
                item = json.loads(row[0])
                item["reflection"] = item["reflection"][:2500]
                item["cause"] = item["cause"][:200]
                entries.append(item)
                if len(compact({"details": entries})) > args.max_chars:
                    entries.pop()
                    break
        return {"details": entries}
    counts = defaultdict(dict)
    for row in db.execute("SELECT module,status,count(*) AS n FROM evidence GROUP BY module,status"):
        counts[row["module"]][row["status"]] = row["n"]
    where, values = where_clause(args)
    pending = db.execute(f"SELECT count(*) FROM evidence WHERE {where}", values).fetchone()[0]
    result = {
        "mode": "incremental", "pending": pending, "batchId": None,
        "moduleCounts": dict(counts), "papers": {}, "items": [], "relatedTopics": [],
        "warnings": warnings,
    }
    if not pending:
        result["note"] = "当前范围没有新增待复盘记录。"
        return result
    candidates = db.execute(
        f"SELECT * FROM evidence WHERE {where} ORDER BY priority DESC,submitted DESC,ref LIMIT ?",
        [*values, args.limit],
    ).fetchall()
    selected, paper_aliases = [], {}
    for row in candidates:
        item = json.loads(row["payload"])
        alias = paper_aliases.setdefault(item["paperId"], "p" + str(len(paper_aliases) + 1))
        result["papers"][alias] = {"id": item["paperId"], "sourceUrl": item["sourceUrl"]}
        brief = {key: item[key] for key in ("ref", "number", "module", "status", "selected", "correct")}
        brief["paper"] = alias
        if item.get("guessed"):
            brief["guessed"] = True
        brief["note"] = (item["reflection"] or item["cause"])[:240]
        brief["noteTruncated"] = len(item["reflection"] or item["cause"]) > 240
        if item["cause"] and item["reflection"]:
            brief["cause"] = item["cause"][:100]
        result["items"].append(brief)
        if len(compact(result)) > args.max_chars - 1800:
            result["items"].pop()
            if not selected:
                raise ValueError("单条记录超过输出预算，请增大 --max-chars。")
            break
        selected.append([row["ref"], row["digest"]])
    refs = {ref for ref, _digest in selected}
    for topic in knowledge["topics"]:
        overlap = refs.intersection(e.get("ref") for e in topic.get("evidence", []))
        if overlap:
            result["relatedTopics"].append({
                "id": topic["id"], "title": topic["title"], "status": topic.get("status"),
                "summary": topic.get("summary", "")[:220], "matchingRefs": sorted(overlap),
            })
        if len(result["relatedTopics"]) >= 3:
            break
    batch_id = uuid.uuid4().hex
    result.update(batchId=batch_id, remaining=pending-len(selected))
    if len(compact(result)) > args.max_chars:
        result["relatedTopics"] = []
    with db:
        db.execute("INSERT INTO batches VALUES(?,?,?)", (batch_id, file_hash(knowledge_path), compact(selected)))
        db.execute("DELETE FROM batches WHERE id NOT IN (SELECT id FROM batches ORDER BY rowid DESC LIMIT 30)")
    return result


def merge_evidence(old, new):
    combined = {entry["ref"]: entry for entry in old}
    for entry in new:
        combined[entry["ref"]] = entry
    return list(combined.values())


def apply(db, records, args):
    patch = json.loads(args.apply.read_text(encoding="utf-8-sig"))
    batch = db.execute("SELECT * FROM batches WHERE id=?", (patch.get("batchId"),)).fetchone()
    if not batch:
        raise ValueError("批次不存在或已提交，请重新准备。")
    knowledge_path = args.knowledge or records / "knowledge.json"
    if file_hash(knowledge_path) != batch["knowledge_hash"]:
        raise ValueError("知识档案已变化，请重新准备后合并。")
    selected = dict(json.loads(batch["items"]))
    refs = patch.get("reviewedRefs", [])
    if not isinstance(refs, list) or not refs or len(refs) != len(set(refs)) or any(ref not in selected for ref in refs):
        raise ValueError("reviewedRefs 必须是本批已处理证据的非空唯一列表。")
    knowledge = read_knowledge(knowledge_path)
    topics = {topic["id"]: topic for topic in knowledge["topics"]}
    for topic in patch.get("topics", []):
        required = ("id", "title", "module", "status", "summary", "evidence", "hypotheses", "nextPractice", "updatedAt")
        if not isinstance(topic, dict) or any(key not in topic for key in required):
            raise ValueError("更新的知识卡缺少字段。")
        if topic["status"] not in {"hypothesis", "supported", "retested"}:
            raise ValueError("知识卡状态无效。")
        previous = topics.get(topic["id"], {})
        topics[topic["id"]] = {**previous, **topic, "evidence": merge_evidence(previous.get("evidence", []), topic["evidence"])}
    review.select_topics(list(topics.values()), None)
    queue = {item["ref"]: item for item in knowledge.get("incrementalTriage", [])}
    for item in patch.get("triage", []):
        if item.get("ref") not in refs or not isinstance(item.get("note"), str) or not item["note"].strip():
            raise ValueError("暂存结论需要本批证据引用和有效说明。")
        queue[item["ref"]] = item
    linked = {item.get("ref") for topic in topics.values() for item in topic.get("evidence", [])}
    if any(ref not in linked and ref not in queue for ref in refs):
        raise ValueError("每条已处理证据都需写入知识卡或暂存结论。")
    knowledge["topics"] = list(topics.values())
    knowledge["incrementalTriage"] = list(queue.values())
    knowledge["lastIncrementalReview"] = {"batchId": patch["batchId"], "reviewedRefs": refs,
                                         "at": datetime.now(timezone.utc).isoformat()}
    with db:
        # Source sync has just rechecked the current files, including edited old notes.
        for ref in refs:
            row = db.execute("SELECT digest FROM evidence WHERE ref=?", (ref,)).fetchone()
            if not row or row[0] != selected[ref]:
                raise ValueError("本批反思已被修改，请重新准备。")
        if file_hash(knowledge_path) != batch["knowledge_hash"]:
            raise ValueError("知识档案已变化，请重新准备。")
        temporary = None
        try:
            with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=knowledge_path.parent, delete=False) as output:
                temporary = Path(output.name)
                json.dump(knowledge, output, ensure_ascii=False, indent=2)
                output.write("\n")
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, knowledge_path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        for ref in refs:
            db.execute("UPDATE evidence SET reviewed_digest=? WHERE ref=?", (selected[ref], ref))
        db.execute("DELETE FROM batches WHERE id=?", (patch["batchId"],))
    return {"saved": True, "reviewed": len(refs), "batchId": patch["batchId"]}


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--records", type=Path)
    parser.add_argument("--knowledge", type=Path)
    parser.add_argument("--paper")
    parser.add_argument("--module")
    parser.add_argument("--question", type=int)
    parser.add_argument("--topic")
    parser.add_argument("--details", nargs="+", metavar="REF")
    parser.add_argument("--limit", type=int, default=12)
    parser.add_argument("--max-chars", type=int, default=10000)
    parser.add_argument("--apply", type=Path, help="已复盘结论的 JSON 文件。")
    args = parser.parse_args()
    if not 1 <= args.limit <= 50 or args.max_chars < 3000:
        parser.error("--limit 范围为 1–50，--max-chars 最少 3000。")
    records = args.records or review.find_records_dir()
    if records is None:
        print(compact({"pending": 0, "note": "当前没有可定位的本地练习档案。"}))
        return 0
    try:
        with closing(connect(records)) as db:
            warnings = sync(db, records)
            result = apply(db, records, args) if args.apply else prepare(db, records, args, warnings)
        print(compact(result))
        return 0
    except (OSError, ValueError, TypeError, sqlite3.Error, KeyError) as error:
        print(str(error), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
