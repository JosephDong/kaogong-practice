"""Read exam reflection exports and emit a compact, evidence-linked JSON digest."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import sys


STATUSES = {"correct", "wrong", "unanswered", "ungradable", "reported-wrong"}
WRONG_STATUSES = {"wrong", "reported-wrong"}
WORKBENCH_DIR = "公考练习台"


def find_records_dir():
    for start in (Path.cwd(), Path(__file__).resolve().parent):
        for location in (start, *start.parents):
            app = location if location.name == WORKBENCH_DIR else location / WORKBENCH_DIR
            if (app / "server.py").is_file() and (app / "dist").is_dir():
                return app / "records"
    return None


def read_collection(path, key, optional=False):
    try:
        if path == "-":
            contents = sys.stdin.buffer.read().decode("utf-8-sig")
        else:
            contents = Path(path).read_text(encoding="utf-8-sig")
        data = json.loads(contents)
    except FileNotFoundError:
        if optional:
            return []
        raise
    except (UnicodeError, json.JSONDecodeError) as error:
        raise ValueError(f"{path} 的 JSON 无法读取：{error}") from error

    if (
        not isinstance(data, dict)
        or type(data.get("schemaVersion")) is not int
        or data["schemaVersion"] != 1
        or not isinstance(data.get(key), list)
        or not all(isinstance(item, dict) for item in data[key])
    ):
        raise ValueError(f"{path} 应使用 schemaVersion: 1，并包含 {key} 对象数组。")
    return data[key]


def read_attempts(inputs, reported_path):
    by_id = {}
    warnings = []
    collections = [(reported_path, True), *inputs] if reported_path is not None else inputs
    for path, optional in collections:
        for attempt in read_collection(path, "attempts", optional):
            attempt_id = attempt.get("id")
            if not isinstance(attempt_id, str) or not attempt_id.strip():
                raise ValueError(f"{path} 有作答缺少有效 id。")
            previous = by_id.get(attempt_id)
            if previous is not None:
                check = lambda item: (item.get("paper", {}).get("id"), item.get("submittedAt"))
                if not isinstance(attempt.get("paper"), dict) or check(previous) != check(attempt):
                    raise ValueError(f"作答 id {attempt_id} 对应多份试卷或作答时间。")
                if previous != attempt:
                    warnings.append(f"{attempt_id} 存在多个快照，读取了最后提供的版本。")
            by_id[attempt_id] = attempt
            if not isinstance(attempt.get("paper"), dict):
                raise ValueError(f"作答 {attempt_id} 缺少 paper 对象。")
    return by_id.values(), warnings


def require_string(item, field, label, default=""):
    value = item.get(field, default)
    if not isinstance(value, str):
        raise ValueError(f"{label} 的 {field} 应为字符串。")
    return value


def collect_questions(attempts):
    questions = []
    reported = set()
    for attempt in attempts:
        attempt_id = attempt["id"]
        paper = attempt["paper"]
        paper_id = require_string(paper, "id", attempt_id).strip()
        submitted_at = require_string(attempt, "submittedAt", attempt_id).strip()
        entries = attempt.get("questions")
        if not paper_id or not submitted_at or not isinstance(entries, list):
            raise ValueError(f"作答 {attempt_id} 缺少 paper.id、submittedAt 或 questions。")
        numbers = set()
        for entry in entries:
            if not isinstance(entry, dict):
                raise ValueError(f"作答 {attempt_id} 包含非对象题目。")
            number = entry.get("number")
            status = require_string(entry, "status", attempt_id)
            if type(number) is not int or number <= 0 or status not in STATUSES:
                raise ValueError(f"作答 {attempt_id} 有题号或状态无效的题目。")
            ref = f"{attempt_id}#q{number}"
            if number in numbers:
                raise ValueError(f"作答证据 {ref} 重复。")
            numbers.add(number)

            reflection = require_string(entry, "reflection", ref).strip()
            cause = require_string(entry, "cause", ref).strip()
            tags = entry.get("tags", [])
            if not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags):
                raise ValueError(f"作答证据 {ref} 的 tags 应为字符串数组。")
            if status == "reported-wrong":
                report_key = (paper_id, number, "".join(reflection.split()) or "".join(cause.split()))
                if report_key in reported:
                    continue
                reported.add(report_key)

            questions.append({
                "ref": ref,
                "questionId": f"{paper_id}#q{number}",
                "paperId": paper_id,
                "paper": require_string(paper, "label", attempt_id) or paper_id,
                "sourceUrl": require_string(paper, "sourceUrl", attempt_id),
                "submittedAt": submitted_at,
                "number": number,
                "module": require_string(entry, "module", ref),
                "status": status,
                "selected": require_string(entry, "selected", ref),
                "correct": require_string(entry, "correct", ref),
                "reflection": reflection,
                "cause": cause,
                "tags": tags,
                **({"guessed": True} if entry.get("guessed") is True else {}),
            })
    return questions


def matches(query, *texts):
    if not query:
        return True
    return any(query.casefold() in text.casefold() for text in texts if isinstance(text, str))


def select_topics(topics, query):
    by_id = {}
    for topic in topics:
        topic_id = topic.get("id")
        if not isinstance(topic_id, str) or not topic_id.strip() or topic_id in by_id:
            raise ValueError("知识记录需要唯一且非空的主题 id。")
        by_id[topic_id] = topic
    return [
        topic for topic_id, topic in by_id.items()
        if matches(query, topic_id, topic.get("title"), topic.get("summary"),
                   " ".join(topic.get("path", [])), " ".join(topic.get("concepts", [])))
    ]


def digest(questions, topics, args, warnings):
    selected = [
        question for question in questions
        if matches(args.paper, question["paper"], question["paperId"])
        and matches(args.module, question["module"])
        and matches(args.tag, *question["tags"])
        and (args.question is None or args.question == question["number"])
    ]
    mentioned_refs = {
        evidence.get("ref") for topic in topics for evidence in topic.get("evidence", [])
        if isinstance(evidence, dict)
    }
    wrong_ids = {
        q["questionId"] for q in selected if q["status"] in WRONG_STATUSES
    }
    module_counts = defaultdict(Counter)
    for question in selected:
        module_counts[question["module"] or "未标注模块"][question["status"]] += 1
    evidence = [
        q for q in selected
        if q["status"] != "correct" or q["questionId"] in wrong_ids or q["reflection"]
        or q["cause"] or q.get("guessed") or q["ref"] in mentioned_refs or args.question is not None
    ]
    evidence.sort(key=lambda q: q["submittedAt"], reverse=True)
    evidence.sort(key=lambda q: q["status"] in {"unanswered", "ungradable"})

    return {
        "attemptCount": len({q["ref"].rsplit("#q", 1)[0] for q in selected if q["status"] != "reported-wrong"}),
        "questionCount": len({q["questionId"] for q in selected}),
        "reportedWrongCount": sum(q["status"] == "reported-wrong" for q in selected),
        "statusCounts": dict(Counter(q["status"] for q in selected)),
        "moduleCounts": dict(module_counts),
        "evidenceCount": len(evidence),
        "warnings": warnings,
        "evidence": evidence[:args.limit],
        "topics": topics,
    }


def positive(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("输入必须是正整数。")
    return number


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="读取公考作答导出和知识档案，生成可核查的复盘摘要。")
    parser.add_argument("inputs", nargs="*", help="UTF-8 作答导出 JSON。可用 - 从标准输入读取一次。")
    parser.add_argument("--records", type=Path, help="指定档案目录。省略时在当前项目或技能来源项目中查找。")
    parser.add_argument("--knowledge", type=Path, help="另行指定知识档案。")
    parser.add_argument("--paper", help="按卷名或来源路径筛选。")
    parser.add_argument("--question", type=positive, help="按题号筛选。")
    parser.add_argument("--module", help="按模块筛选。")
    parser.add_argument("--tag", help="按用户记录的标签筛选。")
    parser.add_argument("--topic", help="筛选知识分支。")
    parser.add_argument("--limit", type=positive, default=40, help="输出证据条数上限。")
    parser.add_argument("--full", action="store_true", help="显式读取完整统计与历史证据。默认使用增量批次。")
    args = parser.parse_args()
    if not args.full and not args.inputs and not args.tag:
        import incremental
        return incremental.main()
    if args.inputs.count("-") > 1:
        parser.error("每次只能从标准输入读取一次。")

    try:
        records = args.records if args.records is not None else find_records_dir()
        inputs = [(path, False) for path in args.inputs]
        if records is not None and not inputs:
            inputs = [(records / "attempts.json", True)]
        attempts, warnings = read_attempts(inputs, records / "reported-evidence.json" if records is not None else None)
        knowledge = args.knowledge
        if knowledge is None and records is not None:
            knowledge = records / "knowledge.json"
        topics = read_collection(knowledge, "topics", args.knowledge is None) if knowledge is not None else []
        result = digest(collect_questions(attempts), select_topics(topics, args.topic), args, warnings)
    except (OSError, ValueError, TypeError) as error:
        print(error, file=sys.stderr)
        return 2

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
