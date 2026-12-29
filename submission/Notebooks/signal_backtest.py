# Общие данные, обучение и исполнение для экспериментов 6 и 6.1.
import numpy as np
import pandas as pd
from catboost import CatBoostClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

minute = pd.Timedelta(minutes=1)
horizon = 15
train_stride_minutes = 20
validation_start = pd.Timestamp("2026-10-15", tz="UTC")
test_start = pd.Timestamp("2026-10-20", tz="UTC")
label_threshold = 0.0015
holding_minutes = 15
entry_delay_minutes = 1
stop_fraction = 0.01
confidence_grid = (0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80)
minimum_validation_trades = 200


def read_rdv(symbol, raw_files):
    if symbol not in raw_files:
        raise FileNotFoundError(f"Исходные CSV для {symbol} не найдены")
    rdv = pd.concat(
        (pd.read_csv(path, usecols=["timestamp", "rd_value"]) for path in raw_files[symbol]),
        ignore_index=True,
    )
    rdv["timestamp"] = pd.to_datetime(rdv["timestamp"], unit="ms", utc=True) + minute
    return rdv.set_index("timestamp")["rd_value"]


def read_samples(path, raw_files, feature_columns, include_rdv):
    frame = pd.read_parquet(path, columns=["timestamp", "source_close", *feature_columns])
    future_time = frame.timestamp.shift(-horizon)
    future_return = frame.source_close.shift(-horizon) / frame.source_close - 1
    minute_number = (frame.timestamp - pd.Timestamp("1970-01-01", tz="UTC")) // minute
    train_mask = future_time.lt(validation_start) & minute_number.mod(train_stride_minutes).eq(0)
    test_mask = frame.timestamp.ge(validation_start)
    valid = future_time.sub(frame.timestamp).eq(horizon * minute) & (train_mask | test_mask)

    sampled = frame.loc[valid, ["timestamp", *feature_columns]].copy()
    if include_rdv:
        rdv = read_rdv(path.stem, raw_files)
        if not rdv.index.is_unique or not sampled.timestamp.isin(rdv.index).all():
            raise ValueError(f"Временные метки RDV и индикаторов не совпадают для {path.stem}")
        sampled["rd_value"] = sampled.timestamp.map(rdv).astype("float32")
    returns = future_return.loc[valid]
    sampled["future_return"] = returns
    sampled["label"] = np.select([returns.lt(-label_threshold), returns.gt(label_threshold)], [0, 2], default=1)
    return sampled

def execution_prices(symbol, signals, raw_files):
    candles = pd.concat(
        (pd.read_csv(path, usecols=["timestamp", "open", "high", "low"])
         for path in raw_files[symbol]), ignore_index=True,
    )
    candles["timestamp"] = pd.to_datetime(candles["timestamp"], unit="ms", utc=True)
    candles = candles.set_index("timestamp").sort_index()
    index = candles.index
    signal_rows = index.get_indexer(signals)
    entry_at = signals + entry_delay_minutes * minute
    exit_at = entry_at + holding_minutes * minute
    entries = index.get_indexer(entry_at)
    exits = index.get_indexer(exit_at)
    complete = ((signal_rows >= 0) & (entries - signal_rows == entry_delay_minutes)
                & (exits - entries == holding_minutes))
    opening, high, low = (candles[col].to_numpy() for col in ("open", "high", "low"))
    valid = (complete & (opening[entries] > 0) & (opening[exits] > 0)
             & (signals.ge(test_start) | exit_at.lt(test_start)).to_numpy())
    rows = entries[valid]
    entry_price = opening[rows]
    exit_price = opening[exits[valid]]
    entry_ms = pd.DatetimeIndex(entry_at[valid]).as_unit("ms").asi8
    exit_ms = pd.DatetimeIndex(exit_at[valid]).as_unit("ms").asi8
    stop_paths = {}
    for side in (-1, 1):
        stop = entry_price * (1 - side * stop_fraction)
        stop_ms, stop_price = exit_ms.copy(), exit_price.copy()
        triggered = np.zeros(len(rows), dtype=bool)
        for offset in range(holding_minutes):
            candle = rows + offset
            extreme = low[candle] if side == 1 else high[candle]
            hit = (~triggered) & (side * (extreme - stop) <= 0)
            gap = side * (opening[candle] - stop) <= 0
            stop_price[hit] = np.where(gap[hit], opening[candle[hit]], stop[hit])
            stop_ms[hit] = entry_ms[hit] + (offset + (~gap[hit]).astype(int)) * 60_000
            triggered |= hit
        stop_paths[side] = (stop_ms, stop_price, triggered)
    return valid, entry_ms, exit_ms, entry_price, exit_price, stop_paths


def fit_models(train, columns):
    catboost = CatBoostClassifier(
        loss_function="MultiClass", iterations=160, depth=6, learning_rate=0.1,
        random_seed=42, thread_count=4, verbose=False, allow_writing_files=False,
    )
    catboost.fit(train[columns], train.label)
    median = train[columns].median()
    lower = train[columns].quantile(0.005)
    upper = train[columns].quantile(0.995)
    assert median.notna().all()


    def logistic_inputs(frame):
        return frame[columns].fillna(median).clip(lower=lower, upper=upper, axis=1)


    logistic = make_pipeline(StandardScaler(), LogisticRegression(C=1.0, max_iter=500))
    logistic.fit(logistic_inputs(train), train.label)
    assert np.array_equal(catboost.classes_, logistic.classes_)
    return {
        "catboost": lambda frame: catboost.predict_proba(frame[columns], thread_count=4),
        "logistic": lambda frame: logistic.predict_proba(logistic_inputs(frame)),
    }


def score_signals(files, raw_files, sample_loader, predictors):
    scored = {"Валидация": [], "Тест": []}
    for path in files:
        sampled = sample_loader(path)
        signals = sampled.loc[sampled.timestamp.ge(validation_start)]
        if signals.empty:
            continue
        valid, entry, exit_, entry_price, exit_price, stops = execution_prices(path.stem, signals.timestamp, raw_files)
        signals = signals.loc[valid]
        if signals.empty:
            continue
        probabilities = {name: predict(signals) for name, predict in predictors.items()}
        signal_ms = pd.DatetimeIndex(signals.timestamp).as_unit("ms").asi8
        for period, select in (("Валидация", signals.timestamp.lt(test_start)),
                               ("Тест", signals.timestamp.ge(test_start))):
            chosen = select.to_numpy()
            if chosen.any():
                batch = pd.DataFrame({
                    "signal_ms": signal_ms[chosen], "entry_ms": entry[chosen],
                    "exit_ms": exit_[chosen], "entry_price": entry_price[chosen],
                    "exit_price": exit_price[chosen],
                })
                for side, (time, price, triggered) in stops.items():
                    batch[f"stop_ms_{side}"] = time[chosen]
                    batch[f"stop_price_{side}"] = price[chosen]
                    batch[f"stop_hit_{side}"] = triggered[chosen]
                for name, proba in probabilities.items():
                    batch[f"side_{name}"] = proba[chosen].argmax(axis=1) - 1
                    batch[f"confidence_{name}"] = proba[chosen].max(axis=1)
                scored[period].append((path.stem, batch))
    return scored



def get_trades(symbols, model, threshold, strategy):
    trades = []
    for symbol, batch in symbols:
        side = batch[f"side_{model}"].to_numpy()
        confidence = batch[f"confidence_{model}"].to_numpy()
        entry = batch.entry_ms.to_numpy()
        exit_ = batch.exit_ms.to_numpy().copy()
        exit_price = batch.exit_price.to_numpy().copy()
        stop_hit = np.zeros(len(batch), dtype=bool)
        if strategy == "stop_1pct":
            for direction in (-1, 1):
                selected = side == direction
                exit_[selected] = batch[f"stop_ms_{direction}"].to_numpy()[selected]
                exit_price[selected] = batch[f"stop_price_{direction}"].to_numpy()[selected]
                stop_hit[selected] = batch[f"stop_hit_{direction}"].to_numpy()[selected]
        free_from = entry[0]
        used = []
        for index in np.flatnonzero((side != 0) & (confidence >= threshold)):
            if entry[index] >= free_from:
                used.append(index)
                free_from = exit_[index]
        if used:
            trade = batch.iloc[used][["signal_ms", "entry_ms", "entry_price"]].copy()
            trade["exit_ms"] = exit_[used]
            trade["exit_price"] = exit_price[used]
            trade["side"] = np.where(side[used] == 1, "long", "short")
            trade["confidence"] = confidence[used]
            trade["exit_reason"] = np.where(stop_hit[used], "stop_loss", "time")
            trade["stop_price"] = (trade.entry_price * (1 - side[used] * stop_fraction)
                                   if strategy == "stop_1pct" else np.nan)
            trade["return_fraction"] = side[used] * (trade.exit_price / trade.entry_price - 1)
            trades.append(trade.assign(symbol=symbol, model=model, strategy=strategy))
    return pd.concat(trades, ignore_index=True) if trades else pd.DataFrame(
        columns=["return_fraction", "exit_reason"])


def metrics(trades):
    returns = trades.return_fraction.astype(float)
    return {"Сделок": len(trades), "Стопов": trades.exit_reason.eq("stop_loss").sum(),
            "Прибыльных, %": 100 * returns.gt(0).mean(),
            "Средняя сделка, %": 100 * returns.mean(),
            "Сумма, номиналов": returns.sum()}



def export_signals(trades, export_path):
    events = []
    for trade_id, trade in enumerate(trades.itertuples(index=False), 1):
        for event, time, price in (("entry", trade.entry_ms, trade.entry_price),
                                   ("exit", trade.exit_ms, trade.exit_price)):
            action = "buy" if (trade.side == "long") == (event == "entry") else "sell"
            events.append({
                "trade_id": trade_id, "symbol": trade.symbol, "model": trade.model,
                "strategy": trade.strategy, "signal_ms": trade.signal_ms,
                "timestamp_ms": time, "event": event, "action": action, "side": trade.side,
                "price": price, "confidence": trade.confidence, "stop_price": trade.stop_price,
                "exit_reason": trade.exit_reason if event == "exit" else "",
                "return_fraction": trade.return_fraction if event == "exit" else np.nan,
            })
    event_table = pd.DataFrame(events).sort_values(["timestamp_ms", "trade_id"], kind="stable")
    temporary = export_path.with_suffix(".tmp")
    event_table.to_csv(temporary, index=False)
    temporary.replace(export_path)
    return event_table


def select_thresholds(scored):
    names = ("catboost", "logistic")
    validation_table = pd.DataFrame([
        {"Модель": name, "Порог": threshold,
         **metrics(get_trades(scored["Валидация"], name, threshold, "timed"))}
        for name in names for threshold in confidence_grid
    ])
    eligible = validation_table.loc[validation_table["Сделок"].ge(minimum_validation_trades)]
    assert set(eligible["Модель"]) == set(names)
    thresholds = (eligible.sort_values(["Сумма, номиналов", "Порог"], ascending=False)
                  .drop_duplicates("Модель").set_index("Модель")["Порог"])
    return validation_table, thresholds
