"""Integration checks with real HTTP, isolated ports, model and SQLite."""
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path
from urllib.request import urlopen, Request
from urllib.error import HTTPError

import numpy as np
from inference.service import Window, inputs, MODEL
from scripts.demo import sample


def launch(stack, cmd, path, **env):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port = str(sock.getsockname()[1])
    proc = stack.enter_context(subprocess.Popen(
        [*cmd, *([] if cmd[0]=='node' else ['--port',port])],
        env={**os.environ,'PORT':port,**env}, stdout=subprocess.DEVNULL))
    stack.callback(proc.terminate)
    base = 'http://127.0.0.1:'+port
    for _ in range(300):
        if proc.poll() is not None:
            raise RuntimeError(cmd)
        try:
            with urlopen(base+path, timeout=2):
                return base
        except OSError:
            time.sleep(.1)
    raise RuntimeError('Startup timeout')


def post(url, data, status=200):
    req = Request(url,json.dumps(data).encode(),{'Content-Type':'application/json'})
    try:
        with urlopen(req,timeout=10) as r:
            assert r.status == status
            return json.load(r)
    except HTTPError as exc:
        assert exc.code == status, exc.read()
        return {}


ref = json.loads(Path('examples/parity.json').read_text())
x = inputs(Window(**ref['request']))
np.testing.assert_allclose(x.iloc[0].to_numpy(), np.array(ref['expected'],dtype=float),
                           rtol=1e-6,atol=1e-7,equal_nan=True)
print('PASS: 81 features vs training Parquet and RD, NEAR',ref['request']['timestamps'][-1])
with ExitStack() as stack:
    db = stack.enter_context(tempfile.TemporaryDirectory())+'/events.db'
    def api(name, **env):
        return launch(stack,[sys.executable,'-m','uvicorn','inference.'+name+':app',
                             '--log-level','warning'],'/openapi.json',**env)
    receiver = api('receiver',EVENT_DB=db)+'/events'
    url = api('service',RECEIVER_URL=receiver)+'/predict'
    w = sample()
    t = w['timestamps']
    for state,patch in [
        ('NOT_READY',dict(status='NOT_READY')),
        ('NOT_READY',dict(window=w['window'][1:],timestamps=t[1:])),
        ('STALE',dict(timestamps=[v-300000 for v in t])),
        ('INVALID',dict(timestamps=[v+300000 for v in t])),
        ('GAP',dict(timestamps=[t[0]-60000]+t[1:])),
        ('GAP',dict(timestamps=[t[1]]+t[1:])),
        ('INVALID',dict(window=[[0]*6]+w['window'][1:])),
        ('INVALID',dict(window=[[1]*5]+w['window'][1:])),
        ('INVALID',dict(timeframe='5m')),
        ('INVALID',dict(schema_version='2.0'))]:
        assert post(url,{**w,**patch}) == {'status':state}
        print('PASS: no prediction',state,list(patch))
    post(url,{**w,'window':[['bad']*6]},422)
    assert not Path(db).exists()
    event = post(url,w)
    assert event.pop('delivery') == 'accepted'
    assert event['window_end_ms']==t[-1] and event['symbol']==w['symbol']
    prob = MODEL.predict_proba(inputs(Window(**w)))[0]
    assert event['direction']==['SELL_HOLD','NEUTRAL','BUY_HOLD'][prob.argmax()]
    assert np.isclose(event['confidence'],prob.max())
    print('PASS: READY -> HTTP -> SQLite',json.dumps(event))
    assert post(url,w)=={**event,'delivery':'duplicate'}
    post(receiver,{**event,'confidence':0.123},409)
    post(receiver,{**event,'schema_version':'2.0'},422)
    post(receiver,{**event,'window_end_ms':t[-2]},422)
    with sqlite3.connect(db) as con:
        assert con.execute('select count(*) from events').fetchone()==(1,)
    print('PASS: duplicate, conflict, schema, binding, one stored event')
    node = launch(stack,['node','screener/server.mjs'],'/api/catalog')
    with urlopen(node+'/api/signals?symbol=NEAR&model=catboost&strategy=timed') as r:
        events=json.load(r)
    assert len(events)==84
    print('PASS: Node.js NEAR, 42 trades, 84 events')
