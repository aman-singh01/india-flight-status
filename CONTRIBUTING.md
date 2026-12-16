# Contributing to India Flight Status

Bug reports, data-source fixes and clearer limits are welcome. I review when I can and do not promise a timeline.

## Set up

```bash
git clone https://github.com/aman-singh01/india-flight-status.git
cd india-flight-status
pip install -r backend/requirements-dev.txt
```

No API keys are needed to run it. The README's Getting started section shows how to start the app, and `SOURCES=demo` runs it on a synthetic feed with no network.

## Before you open a pull request

```bash
ruff check backend/
black --check backend/app backend/tests
pytest -q
node --check frontend/app.js
```

CI runs these and a Docker build. `pre-commit install` sets up the same linting before each commit.

## What a good change looks like

- One topic per pull request, with a test for new behaviour. Please keep tests off the network: use fixtures or made-up data, not live feeds.
- The board shows what the free ADS-B feeds can see, not every flight. Please keep claims about coverage and accuracy in line with the README's Limitations section.
- Do not commit API keys or `.env` files.

## Reporting a bug

Open an issue with the flight number or airport, what the board showed, and what you expected. A time (with time zone) helps, because the data is live.
