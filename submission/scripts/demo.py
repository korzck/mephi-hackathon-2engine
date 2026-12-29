import json
import time
from pathlib import Path
from urllib.request import Request, urlopen


def sample():
    data = json.loads(Path('examples/window.json').read_text())
    end = int(time.time() // 60)*60000
    data['timestamps'] = list(range(end-63*60000,end+1,60000))
    return data


if __name__ == '__main__':
    body = json.dumps(sample()).encode()
    for _ in range(2):
        req = Request('http://127.0.0.1:8000/predict',body,{'Content-Type':'application/json'})
        with urlopen(req, timeout=10) as r:
            print(r.read().decode())
