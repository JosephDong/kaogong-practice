import argparse
import functools
import json
import mimetypes
import os
from pathlib import Path
import re
import shutil
import tempfile
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parent
STATIC_ROOT = (ROOT / "dist").resolve()
DEFAULT_PORT = 25137
SERVICE_ID = "gongkao-practice-local"
MAX_BODY_BYTES = 1024 * 1024
ATTEMPT_PATH = re.compile(r"/api/attempts/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})")
QUESTION_PATH = re.compile(ATTEMPT_PATH.pattern + r"/questions/([1-9][0-9]{0,2})")
DRAFT_PATH = re.compile(r"/api/drafts/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})")
PAPER_FIELDS = ("id", "path", "region", "subject", "variant", "label", "sourceUrl")
STATUSES = {"correct", "wrong", "unanswered", "ungradable", "reported-wrong"}
REFLECTION_FIELDS = {"reflection", "cause", "tags"}
EDITABLE_FIELDS = REFLECTION_FIELDS | {"guessed"}


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def bad_request(message):
    return RequestError(HTTPStatus.BAD_REQUEST, message)


def string_field(value, name, max_length, nonempty=False):
    if not isinstance(value, str) or len(value) > max_length or (nonempty and not value.strip()):
        raise bad_request("Invalid field: " + name)
    return value


def tags_field(value):
    if not isinstance(value, list) or len(value) > 50:
        raise bad_request("Invalid field: tags")
    return [string_field(tag, "tags", 100) for tag in value]


def reflection_fields(value):
    if not isinstance(value, dict):
        raise bad_request("Expected a JSON object")
    return {
        "reflection": string_field(value.get("reflection"), "reflection", 65536),
        "cause": string_field(value.get("cause"), "cause", 2048),
        "tags": tags_field(value.get("tags")),
    }


def answer_field(value, name):
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, list) and len(value) <= 16:
        return [string_field(choice, name, 128) for choice in value]
    return string_field(value, name, 65536)


def validate_paper(paper):
    if not isinstance(paper, dict):
        raise bad_request("Invalid field: paper")
    year = paper.get("year")
    if type(year) is not int or not 1900 <= year <= 2200:
        raise bad_request("Invalid field: paper.year")
    paper = {field: string_field(paper.get(field), "paper." + field, 2048)
             for field in PAPER_FIELDS}
    paper["year"] = year
    return paper


def guessed_field(value):
    if not isinstance(value, bool):
        raise bad_request("Invalid field: guessed")
    return value


def validate_attempt(value, attempt_id):
    if not isinstance(value, dict) or value.get("id") != attempt_id:
        raise bad_request("Attempt ID must match the request path")
    paper = validate_paper(value.get("paper"))

    questions = value.get("questions")
    if not isinstance(questions, list) or not 1 <= len(questions) <= 500:
        raise bad_request("Expected 1 to 500 questions")
    normalized_questions = []
    seen_numbers = set()
    for question in questions:
        if not isinstance(question, dict):
            raise bad_request("Expected question objects")
        number = question.get("number")
        if type(number) is not int or not 1 <= number <= 999 or number in seen_numbers:
            raise bad_request("Invalid or duplicate question number")
        seen_numbers.add(number)
        status = string_field(question.get("status"), "status", 32)
        if status not in STATUSES:
            raise bad_request("Invalid question status")
        normalized_questions.append({
            "number": number,
            "module": string_field(question.get("module"), "module", 128),
            "selected": answer_field(question.get("selected"), "selected"),
            "correct": answer_field(question.get("correct"), "correct"),
            "status": status,
            "guessed": guessed_field(question.get("guessed", False)),
            **reflection_fields(question),
        })

    attempt = {
        "id": attempt_id,
        "paper": paper,
        "submittedAt": string_field(value.get("submittedAt"), "submittedAt", 64, nonempty=True),
        "questions": normalized_questions,
    }
    if "elapsedSeconds" in value:
        elapsed = value["elapsedSeconds"]
        if type(elapsed) is not int or elapsed < 0:
            raise bad_request("Invalid field: elapsedSeconds")
        attempt["elapsedSeconds"] = elapsed
    return attempt


def submitted_snapshot(attempt):
    return {
        **attempt,
        "questions": [
            {key: value for key, value in question.items() if key not in EDITABLE_FIELDS}
            for question in attempt["questions"]
        ],
    }


def validate_draft(value, draft_id):
    if not isinstance(value, dict) or value.get("draftId") != draft_id:
        raise bad_request("Draft ID must match the request path")
    paper = validate_paper(value.get("paper"))
    result = {"draftId": draft_id, "paper": paper}
    for key in ("startedAt", "updatedAt", "baseRevision"):
        number = value.get(key)
        if type(number) is not int or number < 0:
            raise bad_request("Invalid draft field: " + key)
        result[key] = number
    for key in ("answers", "guessed"):
        values = value.get(key, {})
        if not isinstance(values, dict) or len(values) > 500:
            raise bad_request("Invalid draft field: " + key)
        result[key] = {}
        for number, entry in values.items():
            if not isinstance(number, str) or not re.fullmatch(r"[1-9][0-9]{0,2}", number):
                raise bad_request("Invalid draft question number")
            if key == "answers":
                if not isinstance(entry, str) or not re.fullmatch(r"[A-H]{1,8}", entry):
                    raise bad_request("Invalid draft answer")
            else:
                entry = guessed_field(entry)
            result[key][number] = entry
    submission = value.get("submission")
    if submission is not None:
        if not isinstance(submission, dict):
            raise bad_request("Invalid pending submission")
        submission_id = submission.get("id")
        if not isinstance(submission_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._~-]{0,127}", submission_id):
            raise bad_request("Invalid pending submission ID")
        submission = validate_attempt(submission, submission_id)
        if submission["paper"] != paper:
            raise bad_request("Pending submission must use the same paper")
    result["submission"] = submission
    return result


class Records:
    def __init__(self, directory):
        self.directory = directory
        self.attempts_path = directory / "attempts.json"
        self.knowledge_path = directory / "knowledge.json"
        self.drafts_path = directory / "drafts.json"
        self.lock = threading.Lock()

    @staticmethod
    def read(path, default):
        try:
            with path.open(encoding="utf-8-sig") as source:
                return json.load(source)
        except FileNotFoundError:
            return default

    def read_attempts(self):
        records = self.read(self.attempts_path, {"schemaVersion": 1, "attempts": []})
        if (not isinstance(records, dict) or records.get("schemaVersion") != 1
                or not isinstance(records.get("attempts"), list)
                or any(not isinstance(attempt, dict) for attempt in records["attempts"])):
            raise ValueError("Invalid attempts.json format")
        return records

    def read_knowledge(self):
        return self.read(self.knowledge_path, {"schemaVersion": 1, "topics": []})

    def write_json(self, path, records):
        self.directory.mkdir(parents=True, exist_ok=True)
        temp_path = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self.directory, prefix=".attempts-",
                suffix=".tmp", delete=False,
            ) as target:
                temp_path = Path(target.name)
                json.dump(records, target, ensure_ascii=False, indent=2, allow_nan=False)
                target.write("\n")
                target.flush()
                os.fsync(target.fileno())
            os.replace(temp_path, path)
        finally:
            if temp_path is not None:
                temp_path.unlink(missing_ok=True)

    def write_attempts(self, records):
        self.write_json(self.attempts_path, records)

    def read_drafts(self):
        records = self.read(self.drafts_path, {"schemaVersion": 1, "drafts": []})
        if not isinstance(records, dict) or records.get("schemaVersion") != 1 or not isinstance(records.get("drafts"), list):
            raise ValueError("Invalid drafts.json format")
        return records

    def save_draft(self, draft):
        with self.lock:
            records = self.read_drafts()
            existing = next((item for item in records["drafts"] if item["paper"]["id"] == draft["paper"]["id"]), None)
            revision = existing["revision"] if existing else 0
            if revision != draft["baseRevision"]:
                raise RequestError(HTTPStatus.CONFLICT, "Draft changed in another page; reopen before saving")
            saved = {key: value for key, value in draft.items() if key != "baseRevision"}
            saved["revision"] = revision + 1
            records["drafts"] = [item for item in records["drafts"] if item["paper"]["id"] != saved["paper"]["id"]] + [saved]
            self.write_json(self.drafts_path, records)
            return saved

    def delete_draft(self, draft_id, revision):
        with self.lock:
            records = self.read_drafts()
            existing = next((item for item in records["drafts"] if item["draftId"] == draft_id), None)
            if existing and existing["revision"] != revision:
                raise RequestError(HTTPStatus.CONFLICT, "A newer draft was saved; it was not removed")
            if existing:
                records["drafts"].remove(existing)
                self.write_json(self.drafts_path, records)
            return {"deleted": bool(existing)}

    def upsert(self, attempt):
        with self.lock:
            records = self.read_attempts()
            attempts = records["attempts"]
            for existing in attempts:
                if existing.get("id") != attempt["id"]:
                    continue
                if submitted_snapshot(existing) != submitted_snapshot(attempt):
                    raise RequestError(HTTPStatus.CONFLICT, "Attempt ID already has a different submission")
                return existing
            attempts.append(attempt)
            self.write_attempts(records)
            return attempt

    def patch_question(self, attempt_id, number, fields):
        with self.lock:
            records = self.read_attempts()
            for attempt in records["attempts"]:
                if attempt.get("id") != attempt_id:
                    continue
                for question in attempt["questions"]:
                    if question.get("number") == number:
                        question.update(fields)
                        self.write_attempts(records)
                        return question
                break
        raise RequestError(HTTPStatus.NOT_FOUND, "Attempt question not found")


class Handler(BaseHTTPRequestHandler):
    def __init__(self, *args, records, **kwargs):
        self.records = records
        super().__init__(*args, **kwargs)

    def send_json(self, status, data):
        body = json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def request_path(self):
        port = self.server.server_port
        allowed_hosts = ([f"127.0.0.1:{port}"], [f"localhost:{port}"])
        self.request.settimeout(15)
        if self.headers.get_all("Host", []) not in allowed_hosts:
            raise RequestError(HTTPStatus.FORBIDDEN, "Unrecognized loopback host")
        url = urlsplit(self.path)
        if url.scheme or url.netloc or not url.path.startswith("/"):
            raise bad_request("Invalid request path")
        return unquote(url.path, errors="strict")

    def request_json(self):
        expected_origin = "http://" + self.headers["Host"]
        if (self.headers.get_all("Origin", []) != [expected_origin]
                or self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin"):
            raise RequestError(HTTPStatus.FORBIDDEN, "Same-origin request required")
        if self.headers.get_content_type() != "application/json" or self.headers.get("Transfer-Encoding"):
            raise RequestError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "Expected application/json with a fixed length")
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0]):
            raise bad_request("Invalid content length")
        size = int(lengths[0])
        if size > MAX_BODY_BYTES:
            raise RequestError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "Request exceeds 1 MiB")
        raw = self.rfile.read(size)
        if len(raw) != size:
            raise bad_request("Incomplete JSON request")
        try:
            return json.loads(raw.decode("utf-8"), parse_constant=self.invalid_constant)
        except (ValueError, RecursionError):
            raise bad_request("Invalid UTF-8 JSON request")

    @staticmethod
    def invalid_constant(value):
        raise ValueError("Invalid JSON number: " + value)

    def send_static(self, path):
        if "\\" in path or "\x00" in path or ".." in path.split("/"):
            raise RequestError(HTTPStatus.NOT_FOUND, "File not found")
        relative_path = path.lstrip("/") or "index.html"
        target = (STATIC_ROOT / relative_path).resolve()
        try:
            target.relative_to(STATIC_ROOT)
        except ValueError:
            raise RequestError(HTTPStatus.NOT_FOUND, "File not found")
        if not target.is_file():
            raise RequestError(HTTPStatus.NOT_FOUND, "File not found")
        content_type = (
            "text/javascript; charset=utf-8" if target.suffix.lower() in {".js", ".mjs"}
            else mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        )
        with target.open("rb") as source:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(os.fstat(source.fileno()).st_size))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.end_headers()
            if self.command != "HEAD":
                shutil.copyfileobj(source, self.wfile)

    def dispatch(self):
        try:
            path = self.request_path()
            if self.command in {"GET", "HEAD"}:
                if path == "/api/health":
                    self.send_json(HTTPStatus.OK, {"service": SERVICE_ID, "schemaVersion": 1})
                elif path == "/api/records":
                    with self.records.lock:
                        records = self.records.read_attempts()
                    self.send_json(HTTPStatus.OK, records)
                elif path == "/api/knowledge":
                    self.send_json(HTTPStatus.OK, self.records.read_knowledge())
                elif path == "/api/drafts":
                    with self.records.lock:
                        self.send_json(HTTPStatus.OK, self.records.read_drafts())
                elif path.startswith("/api/"):
                    raise RequestError(HTTPStatus.NOT_FOUND, "API endpoint not found")
                else:
                    self.send_static(path)
            elif self.command == "PUT" and (match := ATTEMPT_PATH.fullmatch(path)):
                attempt = validate_attempt(self.request_json(), match[1])
                self.send_json(HTTPStatus.OK, self.records.upsert(attempt))
            elif self.command == "PUT" and (match := DRAFT_PATH.fullmatch(path)):
                self.send_json(HTTPStatus.OK, self.records.save_draft(validate_draft(self.request_json(), match[1])))
            elif self.command == "DELETE" and (match := DRAFT_PATH.fullmatch(path)):
                fields = self.request_json()
                if not isinstance(fields, dict) or type(fields.get("revision")) is not int or fields["revision"] < 0:
                    raise bad_request("Invalid draft revision")
                self.send_json(HTTPStatus.OK, self.records.delete_draft(match[1], fields["revision"]))
            elif self.command == "PATCH" and (match := QUESTION_PATH.fullmatch(path)):
                fields = self.request_json()
                if not isinstance(fields, dict) or not fields or not set(fields).issubset(EDITABLE_FIELDS):
                    raise bad_request("Only reflection, cause, tags, and guessed can be patched")
                normalized = {}
                for key, field in fields.items():
                    normalized[key] = (guessed_field(field) if key == "guessed" else tags_field(field) if key == "tags"
                                       else string_field(field, key, 65536 if key == "reflection" else 2048))
                question = self.records.patch_question(match[1], int(match[2]), normalized)
                self.send_json(HTTPStatus.OK, question)
            else:
                raise RequestError(HTTPStatus.NOT_FOUND, "API endpoint not found")
        except RequestError as error:
            self.send_json(error.status, {"error": str(error)})
        except (BrokenPipeError, ConnectionResetError):
            return
        except TimeoutError:
            self.send_json(HTTPStatus.REQUEST_TIMEOUT, {"error": "Request timed out"})
        except (OSError, ValueError, KeyError, TypeError) as error:
            self.log_error("Local file operation failed: %s", error)
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Could not read or write local files"})

    do_GET = dispatch
    do_HEAD = dispatch
    do_PUT = dispatch
    do_PATCH = dispatch
    do_DELETE = dispatch


def main():
    parser = argparse.ArgumentParser(description="Open Gongkao Practice on this computer")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--records", type=Path, default=ROOT / "records")
    parser.add_argument("--open-browser", action="store_true")
    args = parser.parse_args()
    server_handler = functools.partial(Handler, records=Records(args.records.resolve()))
    with ThreadingHTTPServer(("127.0.0.1", args.port), server_handler) as server:
        url = f"http://127.0.0.1:{server.server_port}/exam.html"
        print(url, flush=True)
        if args.open_browser:
            import webbrowser
            opener = threading.Timer(0.3, webbrowser.open, args=(url,))
            opener.daemon = True
            opener.start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
