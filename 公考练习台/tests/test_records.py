import functools
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

spec = importlib.util.spec_from_file_location('exam_server', Path(__file__).parents[1] / 'server.py')
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)

PAPER = dict(id='test-paper', path='test-paper.md', region='Test', year=2025,
             subject='xingce', variant='Test', label='Test paper', sourceUrl='')


def draft():
    return dict(draftId='draft-1', paper=PAPER, answers={'1': 'B'}, guessed={'1': True},
                startedAt=1000, updatedAt=2000, baseRevision=0, submission=None)


def attempt():
    return dict(id='attempt-1', paper=PAPER, submittedAt='2026-12-10T00:00:00Z',
                questions=[dict(number=1, module='A', selected='B', correct='B', status='correct',
                                reflection='existing note', cause='', tags=[], guessed=True)])


class RecordsTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.records = server.Records(Path(self.directory.name))
        handler = functools.partial(server.Handler, records=self.records)
        self.http = server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.thread.start()
        self.origin = f'http://127.0.0.1:{self.http.server_port}'

    def tearDown(self):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()
        self.directory.cleanup()

    def api(self, path, method='GET', body=None, origin=True):
        headers = {'Content-Type': 'application/json'}
        if origin:
            headers['Origin'] = self.origin
        request = Request(self.origin + path, method=method, headers=headers,
                          data=json.dumps(body).encode() if body is not None else None)
        with urlopen(request, timeout=3) as response:
            return json.load(response)

    def test_draft_survives_reopened_store_and_does_not_submit(self):
        saved = self.api('/api/drafts/draft-1', 'PUT', draft())
        self.assertEqual(saved['revision'], 1)
        reopened = server.Records(Path(self.directory.name))
        restored = reopened.read_drafts()['drafts'][0]
        self.assertEqual(restored['answers'], {'1': 'B'})
        self.assertEqual(restored['guessed'], {'1': True})
        self.assertEqual(self.api('/api/records')['attempts'], [])
        self.assertEqual(self.api('/api/drafts')['drafts'], [restored])

    def test_stale_save_and_cleanup_do_not_overwrite_newer_drafts(self):
        self.api('/api/drafts/draft-1', 'PUT', draft())
        with self.assertRaises(HTTPError) as error:
            self.api('/api/drafts/draft-1', 'PUT', draft())
        self.assertEqual(error.exception.code, 409)
        updated = {**draft(), 'baseRevision': 1, 'answers': {'1': 'A'}}
        self.api('/api/drafts/draft-1', 'PUT', updated)
        with self.assertRaises(HTTPError) as error:
            self.api('/api/drafts/draft-1', 'DELETE', {'revision': 1})
        self.assertEqual(error.exception.code, 409)
        self.assertTrue(self.api('/api/drafts/draft-1', 'DELETE', {'revision': 2})['deleted'])
        self.assertEqual(self.api('/api/drafts')['drafts'], [])

    def test_guess_can_be_changed_without_overwriting_notes_or_breaking_submission_retry(self):
        original = attempt()
        self.api('/api/attempts/attempt-1', 'PUT', original)
        row = self.api('/api/attempts/attempt-1/questions/1', 'PATCH', {'guessed': False})
        self.assertFalse(row['guessed'])
        self.assertEqual(row['reflection'], 'existing note')
        row = self.api('/api/attempts/attempt-1/questions/1', 'PATCH', {'reflection': 'new note'})
        self.assertFalse(row['guessed'])
        retried = self.api('/api/attempts/attempt-1', 'PUT', original)
        self.assertEqual(retried['questions'][0]['reflection'], 'new note')
        self.assertFalse(retried['questions'][0]['guessed'])
        self.assertEqual(len(self.api('/api/records')['attempts']), 1)

    def test_legacy_attempts_still_accept_retry_and_guess_patch(self):
        legacy = attempt()
        legacy['questions'][0].pop('guessed')
        self.records.write_attempts({'schemaVersion': 1, 'attempts': [legacy]})
        self.api('/api/attempts/attempt-1', 'PUT', legacy)
        row = self.api('/api/attempts/attempt-1/questions/1', 'PATCH', {'guessed': True})
        self.assertTrue(row['guessed'])
        self.assertEqual(row['status'], 'correct')

    def test_invalid_payload_and_cross_origin_write_are_rejected(self):
        for fields in ({'answers': {'0': 'A'}}, {'guessed': {'1': 'yes'}}, {'baseRevision': True}):
            with self.assertRaises(HTTPError) as error:
                self.api('/api/drafts/draft-1', 'PUT', {**draft(), **fields})
            self.assertEqual(error.exception.code, 400)
        with self.assertRaises(HTTPError) as error:
            self.api('/api/drafts/draft-1', 'PUT', draft(), origin=False)
        self.assertEqual(error.exception.code, 403)


if __name__ == '__main__':
    unittest.main()
