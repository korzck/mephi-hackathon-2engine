"""Start all three localhost processes and stop them together."""
import signal
import subprocess
import sys
import time

children = []
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
try:
    for name,port in [('receiver',8001),('service',8000)]:
        children.append(subprocess.Popen([sys.executable,'-m','uvicorn',
                         'inference.'+name+':app','--port',str(port)]))
    children.append(subprocess.Popen(['node','screener/server.mjs']))
    while all(p.poll() is None for p in children):
        time.sleep(.5)
    sys.exit('One of the services stopped. Check ports 3000, 8000, 8001.')
except KeyboardInterrupt:
    pass
finally:
    for p in children:
        if p.poll() is None:
            p.terminate()
    for p in children:
        p.wait()
