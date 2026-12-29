"""Minute bar inference and HTTP delivery to the test receiver."""
import json
import os
import time
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError

import numpy as np
import pandas as pd
from catboost import CatBoostClassifier
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .features import build_indicators, ohlcv

ROOT = Path(__file__).resolve().parents[1]
MINUTE = 60_000
MODEL = CatBoostClassifier()
MODEL.load_model(str(ROOT / 'models/direction.cbm'))
CONFIG = json.loads((ROOT / 'models/config.json').read_text())
assert MODEL.feature_names_ == CONFIG['features']
app = FastAPI(title='MarketScreener', version='1.0')


class Window(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid', allow_inf_nan=False)
    schema_version: str
    symbol: str = Field(pattern=r'^[A-Za-z0-9._-]{1,48}$')
    timeframe: str
    status: str
    timestamps: list[int]
    window: list[list[float]]
    history: list[list[float]] = Field(default_factory=list)
    history_times: list[int] = Field(default_factory=list)


def validate(w, now):
    if w.schema_version != '1.0' or w.timeframe != '1m':
        return 'INVALID'
    if w.status == 'NOT_READY':
        return 'NOT_READY'
    if w.status != 'READY' or len(w.timestamps) != len(w.window) or len(w.history_times) != len(w.history):
        return 'INVALID'
    if len(w.window) < 64:
        return 'NOT_READY'
    if len(w.window) != 64:
        return 'INVALID'
    times = w.history_times + w.timestamps
    if any(t <= 0 or t % MINUTE for t in times) or times[-1] > now:
        return 'INVALID'
    if any(b-a != MINUTE for a,b in zip(times, times[1:])):
        return 'GAP'
    if now - times[-1] >= 2 * MINUTE:
        return 'STALE'
    for row in w.history + w.window:
        if len(row) != 6:
            return 'INVALID'
        o,h,l,c,v,rd = row
        if not (0 < l <= min(o,c) <= max(o,c) <= h and v >= 0):
            return 'INVALID'
    return 'READY'


def inputs(w):
    times = pd.to_datetime(w.history_times + w.timestamps, unit='ms', utc=True)
    data = pd.DataFrame(w.history + w.window, index=times, columns=ohlcv + ['rd_value'])
    data.index.name = 'timestamp'
    x = build_indicators(data[ohlcv]).tail(1).copy()
    x['rd_value'] = np.float32(data.rd_value.iloc[-1])
    return x[MODEL.feature_names_]


@app.post('/predict')
def predict(w: Window):
    state = validate(w, int(time.time()*1000))
    if state != 'READY':
        return {'status': state}
    x = inputs(w)
    p = MODEL.predict_proba(x)[0]
    if not np.isfinite(p).all() or not np.isclose(p.sum(), 1):
        raise HTTPException(500, 'Invalid probabilities')
    end = w.timestamps[-1]
    result = dict(schema_version='1.0', model_version='catboost-1', symbol=w.symbol,
                  timeframe='1m', window_end_ms=end, status='READY',
                  event_id=f'catboost-1:{w.symbol}:1m:{end}',
                  direction=CONFIG['classes'][int(p.argmax())], confidence=float(p.max()),
                  missing_features=int(x.isna().sum().sum()))
    url = os.getenv('RECEIVER_URL','http://127.0.0.1:8001/events')
    request = Request(url, json.dumps(result).encode(), {'Content-Type':'application/json'})
    try:
        with urlopen(request, timeout=5) as response:
            ack = json.load(response)
    except HTTPError as exc:
        raise HTTPException(409 if exc.code == 409 else 502, 'Receiver rejected event') from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(502, 'Receiver unavailable') from exc
    if ack.get('event_id') != result['event_id'] or ack.get('delivery') not in ('accepted','duplicate'):
        raise HTTPException(502, 'Invalid acknowledgement')
    return {**result, 'delivery':ack['delivery']}
