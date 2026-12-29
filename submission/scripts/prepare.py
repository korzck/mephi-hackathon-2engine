"""Verify the organizer archive before generating training inputs."""
from collections import defaultdict
from hashlib import sha256
from pathlib import Path
import os
import zipfile
import pandas as pd
from inference.features import load_candles, build_indicators

default = Path('Notebooks/Data/marketscreener-2026-10-v1')
root = Path(os.getenv('MARKET_DATA',default))
manifest = default/'manifests/2026-10-sha256sums.txt'
entries = [line.split(maxsplit=1) for line in manifest.read_text().splitlines()]
archive = os.getenv('ARCHIVE')
if archive:
    with zipfile.ZipFile(archive) as z:
        for digest,name in entries:
            data = z.read(name)
            assert sha256(data).hexdigest()==digest, name
            target = root/name
            target.parent.mkdir(parents=True,exist_ok=True)
            if not target.exists():
                target.write_bytes(data)
groups = defaultdict(list)
for digest,name in entries:
    path = root/name
    if not path.exists():
        raise SystemExit('Missing raw data. Run make train ARCHIVE=/path/to/marketscreener-2026-10-v1.zip')
    if sha256(path.read_bytes()).hexdigest()!=digest:
        raise ValueError(name)
    groups[path.stem].append(path)
assert len(groups)==243 and len(entries)==5698
assert set((root/'raw/marketscreener').glob('*/*.csv'))=={root/n for _,n in entries}
print('Verified 5698 CSV files for 243 instruments',flush=True)
out = Path('Notebooks/Indicators')
out.mkdir(exist_ok=True)
for i,(symbol,files) in enumerate(sorted(groups.items()),1):
    frame = build_indicators(load_candles(sorted(files)))
    frame.to_parquet(out/f'{symbol}.parquet',index=False)
    if i%50==0 or i==243:
        print(i,'/ 243',flush=True)
