"""Run the real page against synthetic questions and isolated records in headless Edge."""
import functools
from http import HTTPStatus
import os
from pathlib import Path
import subprocess
import tempfile
import threading

from test_records import server


BANK = '''
const paper = {id:'test-paper',path:'test-paper.md',region:'Test',year:2025,
  subject:'xingce',variant:'Test',label:'Test paper',sourceUrl:'',count:2};
export async function getCatalog() { return [paper]; }
export async function loadPaper() { return [1,2].map(number => ({number,module:'Test module',
  stem:'Synthetic question '+number,correct:[number===1?'B':'A'],
  options:[{key:'A',text:'A'},{key:'B',text:'B'}],material:'',explanation:''})); }
'''

DRIVER = r'''
<!doctype html><html><body><p id="result">RUNNING</p><iframe id="app" src="/exam.html"></iframe>
<script>
const app = document.querySelector('#app');
const result = document.querySelector('#result');
let phase='initial';
const doc = () => app.contentDocument;
const $ = selector => doc()?.querySelector(selector);
const assert = (value, message) => { if (!value) throw Error(message); };
const wait = async (predicate, label) => {
  for (let i=0;i<400;i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw Error('Timed out: '+label+' at '+phase+'; '+($('#notice')?.textContent??'')+'; '+($('#source-state')?.textContent??''));
};
const ready = () => wait(() => $('#load-paper') && !$('#load-paper').disabled, 'catalog');
const opened = () => wait(() => $('#session') && !$('#session').hidden, 'paper');
const navigate = async url => {
  await new Promise(resolve => { app.onload=resolve; app.src=url; });
  await ready();
};
const input = (control, value) => {
  control.value = value;
  control.dispatchEvent(new app.contentWindow.Event('input', {bubbles:true}));
};
(async () => {
  await ready();
  $('#load-paper').click(); await opened();
  $('#q-1 input[value="B"]').click();
  $('#q-1 .guess-control input').click();
  $('#save-progress').click();
  await wait(() => $('#paper-status').textContent.includes('进度已保存到本机文件'), 'save');
  // A new page with no browser draft must recover from the server's saved file.
  app.contentWindow.localStorage.clear();
  phase='resume';
  await navigate('/exam.html?resume');
  $('[data-view="history"]').click();
  await wait(() => $('.draft-list button'), 'unfinished record');
  $('.draft-list button').click(); await opened();
  assert($('#q-1 input[value="B"]').checked, 'saved answer restored');
  assert($('#q-1 .guess-control input').checked, 'saved guess restored');
  assert(!$('#q-2 input[value="A"]').checked, 'unfinished answer remains empty');
  $('#q-2 input[value="A"]').click();
  $('#submit-paper').click();
  await wait(() => !$('#report').hidden, 'submit');
  assert($('#report').textContent.includes('标记蒙题 1'), 'guess count on report');
  $('#q-2 .guess-control input').click();
  await wait(() => !$('#q-2 .guess-control input').disabled, 'post-submit guess');
  $('#q-1 .guess-control input').click();
  await wait(() => !$('#q-1 .guess-control input').disabled, 'unmark guess');
  const note = $('#q-2 textarea');
  input(note,'first'); note.setSelectionRange(5,5);
  note.dispatchEvent(new app.contentWindow.KeyboardEvent('keydown', {key:'Enter',shiftKey:true,bubbles:true,cancelable:true}));
  assert(note.value==='first\n', 'Shift+Enter inserts newline');
  input(note,note.value+'second');
  note.dispatchEvent(new app.contentWindow.KeyboardEvent('keydown', {key:'Enter',bubbles:true,cancelable:true}));
  await wait(() => $('#q-2 .note-control').textContent.includes('已保存到练习记录'), 'Enter saves reflection');
  $('#only-guessed').click();
  assert($('#q-1').hidden && !$('#q-2').hidden, 'guess filter works');
  phase='verify';
  await navigate('/exam.html?verify');
  $('[data-view="history"]').click();
  await wait(() => $('.history-paper button'), 'submitted history');
  assert(!$('.draft-list button'), 'submitted draft cleaned up');
  $('.history-paper button').click(); await opened();
  assert(!$('#q-1 .guess-control input').checked && $('#q-2 .guess-control input').checked, 'guess edits persisted');
  assert($('#q-2 textarea').value==='first\nsecond', 'multiline reflection persisted');
  result.textContent='DATA_TEST_RESULT=PASS';
})().catch(error => {result.textContent='DATA_TEST_RESULT=FAIL: '+error.message;});
</script></body></html>
'''


class Handler(server.Handler):
    def log_message(self, *args):
        pass

    def send_header(self, keyword, value):
        # Permit the isolated test driver to host the real page in its same-origin frame.
        if keyword.lower() != 'x-frame-options':
            super().send_header(keyword, value)

    def send_static(self, path):
        if path not in {'/bank.mjs', '/__browser_test.html'}:
            return super().send_static(path)
        content = (BANK if path == '/bank.mjs' else DRIVER).encode('utf-8')
        self.send_response(HTTPStatus.OK)
        self.send_header('Content-Type', 'text/javascript' if path == '/bank.mjs' else 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(content)))
        self.end_headers()
        self.wfile.write(content)


def main():
    edge = os.environ.get('EXAM_TEST_BROWSER', r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe')
    if not Path(edge).is_file():
        raise SystemExit('Set EXAM_TEST_BROWSER to a Chromium browser executable.')
    with tempfile.TemporaryDirectory(prefix='gongkao-browser-') as directory:
        records = server.Records(Path(directory) / 'records')
        http = server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Handler, records=records))
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        try:
            result = subprocess.run([edge, '--headless=new', '--disable-gpu', '--no-first-run',
                '--no-default-browser-check', '--user-data-dir=' + str(Path(directory) / 'browser'),
                '--dump-dom', '--virtual-time-budget=20000',
                f'http://127.0.0.1:{http.server_port}/__browser_test.html'],
                capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=40)
            if 'DATA_TEST_RESULT=PASS</p>' not in result.stdout:
                import re
                status = re.search(r'<p id="result">(.*?)</p>', result.stdout)
                raise AssertionError(status.group(1) if status else result.stderr[-1500:])
            saved = records.read_attempts()['attempts']
            assert len(saved) == 1 and saved[0]['questions'][1]['guessed']
            assert not records.read_drafts()['drafts']
            print('Browser smoke passed: disk-only resume, submission, guess edits/filter, Shift+Enter, reflection save/reload.')
        finally:
            http.shutdown()
            http.server_close()
            thread.join()


if __name__ == '__main__':
    main()
