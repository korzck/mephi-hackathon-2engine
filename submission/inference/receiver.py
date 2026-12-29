"""Versioned test receiver backed by a persistent SQLite primary key."""
import os
import sqlite3
from contextlib import closing
from typing import Literal
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field

app = FastAPI(title='Direction receiver', version='1.0')


class Event(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid', allow_inf_nan=False)
    schema_version: Literal['1.0']
    model_version: Literal['catboost-1']
    timeframe: Literal['1m']
    status: Literal['READY']
    symbol: str = Field(pattern=r'^[A-Za-z0-9._-]{1,48}$')
    window_end_ms: int = Field(gt=0, multiple_of=60000)
    direction: Literal['SELL_HOLD','NEUTRAL','BUY_HOLD']
    confidence: float = Field(ge=0, le=1)
    missing_features: int = Field(ge=0,le=81)
    event_id: str


@app.post('/events')
def receive(event: Event):
    key = f'{event.model_version}:{event.symbol}:{event.timeframe}:{event.window_end_ms}'
    if event.event_id != key:
        raise HTTPException(422,'Event key mismatch')
    payload = event.model_dump_json()
    with closing(sqlite3.connect(os.getenv('EVENT_DB','events.sqlite3'))) as db, db:
        db.execute('CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, payload TEXT NOT NULL)')
        added = db.execute('INSERT OR IGNORE INTO events VALUES (?,?)',(key,payload)).rowcount
        if not added and db.execute('SELECT payload FROM events WHERE id=?',(key,)).fetchone()[0] != payload:
            raise HTTPException(409,'Conflicting result for this window')
    return dict(event_id=key, delivery='accepted' if added else 'duplicate')
