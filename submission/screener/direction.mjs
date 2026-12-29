const minute = 60_000;

// Retrospective swing segmentation for visual inspection of historical prices.
// A reversal requires a 0.6% move from the running extremum.
export function directionStates(bars, { confirmedOnly = false } = {}) {
  const output = [];
  let block = [];
  function flush() {
    if (!block.length) return;
    const points = block.map((bar, i) => {
      const start = Math.max(0, i - 2);
      const values = block.slice(start, i + 1).map(row => row[4]).sort((a, b) => a - b);
      return values[Math.floor(values.length / 2)];
    });
    let pivot = 0;
    let low = 0;
    let high = 0;
    let side = 0;
    const segments = [];
    for (let i = 1; i < points.length; i++) {
      if (side === 0) {
        if (points[i] < points[low]) low = i;
        if (points[i] > points[high]) high = i;
        if (points[i] / points[low] >= 1.006) {
          if (low > 0) segments.push([0, low, 0]);
          pivot = low; high = i; side = 1;
        } else if (points[i] / points[high] <= 0.994) {
          if (high > 0) segments.push([0, high, 0]);
          pivot = high; low = i; side = -1;
        }
      } else if (side === 1) {
        if (points[i] >= points[high]) high = i;
        if (points[i] / points[high] <= 0.994) {
          segments.push([pivot, high, 1]);
          pivot = high; low = i; side = -1;
        }
      } else {
        if (points[i] <= points[low]) low = i;
        if (points[i] / points[low] >= 1.006) {
          segments.push([pivot, low, -1]);
          pivot = low; high = i; side = 1;
        }
      }
    }
    const last = points.length - 1;
    const tailMove = points[last] / points[pivot] - 1;
    if (!confirmedOnly) segments.push([pivot, points.length, Math.abs(tailMove) >= 0.0015 ? Math.sign(tailMove) : 0]);
    for (const [start, end, direction] of segments) {
      const finish = Math.min(end, last);
      const change = points[finish] / points[start] - 1;
      const strength = direction === 0 ? 0 : Math.abs(change) >= 0.02 ? 3 : Math.abs(change) >= 0.01 ? 2 : 1;
      for (let i = start; i < end; i++) {
        output.push([block[i][0], direction, strength, change, 0, direction]);
      }
    }
    block = [];
  }
  for (const bar of bars) {
    if (!Number.isFinite(bar[4]) || bar[4] <= 0) { flush(); continue; }
    if (block.length && bar[0] - block.at(-1)[0] !== minute) flush();
    block.push(bar);
  }
  flush();
  return output;
}
