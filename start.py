"""Start the portable practice platform; no third-party Python packages required."""
import argparse
import json
from pathlib import Path
import runpy
import sys
from urllib.request import urlopen
import webbrowser


def main():
    if sys.version_info < (3, 8):
        raise SystemExit('Python 3.8 or newer is required.')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=25137)
    parser.add_argument('--no-browser', action='store_true')
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error('Port must be between 0 and 65535.')
    url = f'http://127.0.0.1:{args.port}'
    if args.port:
        try:
            with urlopen(url + '/api/health', timeout=1) as response:
                health = json.load(response)
            if health.get('service') == 'gongkao-practice-local' and health.get('schemaVersion') == 1:
                print(url + '/exam.html', flush=True)
                if not args.no_browser:
                    webbrowser.open(url + '/exam.html')
                return
        except (OSError, ValueError):
            pass
    script = Path(__file__).resolve().parent / '公考练习台' / 'server.py'
    sys.argv = [str(script), '--port', str(args.port)]
    if not args.no_browser:
        sys.argv.append('--open-browser')
    try:
        runpy.run_path(str(script), run_name='__main__')
    except OSError as error:
        raise SystemExit(f'Could not start the local service: {error}. Try --port 25138.')


if __name__ == '__main__':
    main()
