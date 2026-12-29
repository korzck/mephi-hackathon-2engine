import numpy as np
import pandas as pd

minute = pd.Timedelta(minutes=1)

def ratio(numerator, denominator):
    return numerator / denominator.where(denominator != 0)


def ema(series, n):
    return series.ewm(span=n, min_periods=n, adjust=False).mean()


def wilder(series, n):
    series = series.dropna()
    seed = series.rolling(n).mean().dropna().iloc[:1]
    if seed.empty:
        return pd.Series(np.nan, index=series.index)
    seeded = pd.concat([seed, series.iloc[n:]])
    return seeded.ewm(alpha=1 / n, adjust=False).mean()


def rsi(close, n):
    change = close.diff()
    gains = wilder(change.clip(lower=0), n).reindex(close.index)
    losses = wilder(-change.clip(upper=0), n).reindex(close.index)
    total = gains + losses
    return (100 * ratio(gains, total)).mask(total == 0, 50)


def atr(frame, n):
    previous = frame.close.shift()
    true_range = pd.concat([
        frame.high - frame.low,
        (frame.high - previous).abs(),
        (frame.low - previous).abs(),
    ], axis=1).max(axis=1)
    return wilder(true_range, n).reindex(frame.index)


def donchian(frame, n):
    high = frame.high.shift().rolling(n).max()
    low = frame.low.shift().rolling(n).min()
    return ratio(frame.close - low, high - low)


def zscore(series, n):
    previous = series.shift().rolling(n)
    return ratio(series - previous.mean(), previous.std(ddof=0))


def minute_features(frame):
    close, high, low, volume = frame.close, frame.high, frame.low, frame.volume
    log_close = np.log(close)
    returns = log_close.diff()
    result = {}
    averages = {n: ema(close, n) for n in (1, 2, 3, 5, 10, 20, 60, 120)}
    for n, average in averages.items():
        result[f"ema_{n}"] = average
    for n in (5, 10, 20, 60):
        result[f"ema_distance_{n}"] = ratio(close, averages[n]) - 1
    for fast, slow in ((5, 20), (20, 60)):
        result[f"ema_spread_{fast}_{slow}"] = ratio(averages[fast] - averages[slow], close)
    for n in (15, 60):
        x = pd.Series(np.arange(len(frame), dtype=float), index=frame.index)
        rolling = log_close.rolling(n)
        result[f"slope_{n}"] = rolling.cov(x) / (n * (n + 1) / 12)
        result[f"trend_r2_{n}"] = rolling.corr(x).pow(2).clip(0, 1)
    for name, n in (("lips", 5), ("teeth", 8), ("jaw", 13)):
        result[f"alligator_{name}"] = wilder((high + low) / 2, n)
    for n in (1, 3, 5, 15, 30, 60):
        result[f"roc_{n}"] = close.pct_change(n, fill_method=None)
    for n in (7, 14, 28):
        result[f"rsi_{n}"] = rsi(close, n)
    for fast, slow, signal in ((5, 13, 4), (12, 26, 9)):
        line = ema(close, fast) - ema(close, slow)
        result[f"macd_hist_{fast}_{slow}_{signal}"] = line - ema(line, signal)
    for n in (10, 20, 50):
        mean = close.rolling(n).mean()
        std = close.rolling(n).std(ddof=0)
        result[f"bollinger_pct_b_{n}_2"] = ratio(close - (mean - 2 * std), 4 * std)
    for n, k in ((10, 2), (20, 1.5), (20, 2), (50, 2)):
        rolling = close.rolling(n)
        result[f"bollinger_width_{n}_{k}"] = ratio(2 * k * rolling.std(ddof=0), rolling.mean())
    for n in (7, 14, 28):
        result[f"atr_pct_{n}"] = ratio(atr(frame, n), close)
    for n in (15, 60):
        result[f"volatility_{n}"] = returns.rolling(n).std(ddof=0)
    for n in (20, 60):
        result[f"donchian_{n}"] = donchian(frame, n)
        result[f"relative_volume_{n}"] = ratio(volume, volume.shift().rolling(n).mean())

    typical = (high + low + close) / 3
    money = typical * volume
    change = typical.diff()
    positive = money.where(change > 0, 0).where(change.notna()).rolling(14).sum()
    negative = money.where(change < 0, 0).where(change.notna()).rolling(14).sum()
    result["mfi_14"] = 100 * ratio(positive, positive + negative)
    result["candle_body"] = ratio(close - frame.open, high - low)
    result["candle_upper_wick"] = ratio(high - frame[["open", "close"]].max(axis=1), high - low)
    result["candle_lower_wick"] = ratio(frame[["open", "close"]].min(axis=1) - low, high - low)

    up = returns.gt(0).where(returns.notna())
    log_volume = np.log1p(volume)
    for n in (15, 60):
        result[f"efficiency_{n}"] = ratio(close.diff(n).abs(), close.diff().abs().rolling(n).sum())
        result[f"up_fraction_{n}"] = up.astype(float).rolling(n).mean()
        result[f"drawdown_{n}"] = ratio(close, high.rolling(n).max()) - 1
        result[f"bounce_{n}"] = ratio(close, low.rolling(n).min()) - 1
        result[f"up_volume_fraction_{n}"] = ratio((volume * up.astype(float)).rolling(n).sum(), volume.rolling(n).sum())
    for n in (20, 60):
        result[f"volume_z_{n}"] = zscore(log_volume, n)
        result[f"return_z_{n}"] = zscore(returns, n)
    for n in (30, 60):
        result[f"return_volume_corr_{n}"] = returns.rolling(n).corr(log_volume.diff()).clip(-1, 1)
    result["volatility_ratio_15_60"] = ratio(result["volatility_15"], result["volatility_60"])
    result["roc_acceleration"] = result["roc_5"] / 5 - result["roc_15"] / 15
    return pd.DataFrame(result, index=frame.index)

ohlcv = ["open", "high", "low", "close", "volume"]


def load_candles(paths):
    frame = pd.concat([
        pd.read_csv(path, usecols=["timestamp", *ohlcv]) for path in paths
    ], ignore_index=True)
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], unit="ms", utc=True) + minute
    frame = frame.set_index("timestamp").sort_index()
    if not frame.index.is_unique:
        raise ValueError(f"Дубли времени: {paths[0].stem}")
    return frame


def higher_features(frame, n):
    rule = f"{n}min"
    resampled = frame.resample(rule, closed="right", label="right")
    candles = resampled.agg({"open": "first", "high": "max", "low": "min",
                             "close": "last", "volume": "sum"})
    candles = candles.loc[resampled.size().eq(n)]
    columns = [f"{name}_{n}m" for name in ("roc_3", "ema_distance_20", "rsi_14", "atr_pct_14", "donchian_20")]
    blocks = []
    step = n * minute
    groups = candles.index.to_series().diff().ne(step).cumsum()
    for _, block in candles.groupby(groups, sort=False):
        close = block.close
        blocks.append(pd.DataFrame(dict(zip(columns, [
            close.pct_change(3, fill_method=None),
            ratio(close, ema(close, 20)) - 1,
            rsi(close, 14),
            ratio(atr(block, 14), close),
            donchian(block, 20),
        ])), index=block.index))
    if not blocks:
        return pd.DataFrame(index=frame.index, columns=columns, dtype=float)
    return pd.concat(blocks).reindex(frame.index, method="ffill", tolerance=step - minute)


def build_indicators(frame):
    groups = frame.index.to_series().diff().ne(minute).cumsum()
    blocks = []
    for _, block in frame.groupby(groups, sort=False):
        blocks.append(pd.concat([
            minute_features(block), higher_features(block, 5), higher_features(block, 15)
        ], axis=1))
    features = pd.concat(blocks).replace([np.inf, -np.inf], np.nan)
    assert features.shape[1] == 80 and features.columns.is_unique
    return features.astype("float32").assign(source_close=frame.close).reset_index()


