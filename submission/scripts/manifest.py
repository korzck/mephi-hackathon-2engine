"""Check the released files or explicitly re-index a locally trained release."""
from hashlib import sha256
from pathlib import Path
import json
import sys

manifest = Path('manifest.json')
def digest(p):
    return {'bytes':p.stat().st_size, 'sha256':sha256(p.read_bytes()).hexdigest()}

if '--write' in sys.argv:
    files = [p for p in sorted(Path('.').rglob('*')) if p.is_file()
             and not any(x.startswith('.') or x in {'raw','__pycache__'} for x in p.parts)
             and p!=manifest and p.suffix not in {'.parquet','.zip','.sqlite3','.tmp'}]
    manifest.write_text(json.dumps({str(p):digest(p) for p in files},indent=2)+'\n')
items = json.loads(manifest.read_text())
bad = [name for name,expected in items.items()
       if not Path(name).is_file() or digest(Path(name))!=expected]
if bad:
    raise SystemExit('Missing or changed: '+', '.join(bad))
print('SHA-256 OK:',len(items),'files')
