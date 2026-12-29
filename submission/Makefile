PYTHON ?= python3.12
VENV ?= .venv
PY = $(VENV)/bin/python
export PYTHONPATH := .
export PYTHONDONTWRITEBYTECODE := 1
export PATH := $(abspath $(VENV))/bin:$(PATH)
.PHONY: install train prepare evaluate test run demo web api receiver verify
install:
	$(PYTHON) -m venv $(VENV)
	$(PY) -m pip install -r requirements.txt
prepare:
	$(PY) scripts/prepare.py
train: prepare
	$(MAKE) evaluate
evaluate:
	$(PY) -m nbconvert --to notebook --execute --inplace notebook.ipynb --ExecutePreprocessor.kernel_name=python3 --ExecutePreprocessor.timeout=1800
test:
	$(PY) tests/check.py
api:
	$(PY) -m uvicorn inference.service:app --port 8000
receiver:
	$(PY) -m uvicorn inference.receiver:app --port 8001
web:
	node screener/server.mjs
run:
	$(PY) scripts/run.py
demo:
	$(PY) scripts/demo.py
verify:
	$(PY) scripts/manifest.py
