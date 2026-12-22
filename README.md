# OpenTender India — EHM Consultancy Tender Intelligence Platform

**An end-to-end Indian public procurement intelligence platform** covering Pan-India, Central Ministry, PSU, and State eProcurement portals — combining a polite Python ingestion & PDF extraction pipeline, an indexed SQLite search backend, EHM Consultancy's 10-pillar bid-fit scoring model, and a grounded React + TypeScript dashboard.

> **Disclaimer:** OpenTender India is an independent intelligence tool and is not affiliated with the Government of India or any procurement authority. Always verify tender clauses and deadlines on the linked official portal before bidding. Always respect portal `robots.txt` rules and never bypass CAPTCHAs or logins.

[License: AGPL-3.0](LICENSE) · Runs at **₹0/month** locally in offline grounded mode (optional LLM key supported).

---

## Architecture Overview

```text
+-------------------------------------------------------------------+
| Official Portals (GeM BidPlus, CPPP, GePNIC States/PSUs, Agencies)|
+---------------------------------+---------------------------------+
                                  |
                                  v  (cli.py fetch / fetch-browser)
+-------------------------------------------------------------------+
| Python Ingestion, Validation & PDF Pipeline                       |
|  - cli.py                 : Orchestrator CLI                      |
|  - scrapers/adapters/     : HTTP & HTML-compat adapters           |
|  - scrapers/browser_session.py : Headless Chrome session collector|
|  - scrapers/pdf_extractor.py   : pypdf NIT/BOQ criteria + chunks  |
|  - services/tender_index.py    : SQLite + compressed index builder|
|  - services/ai_analyzer.py     : Mode B offline PDF analyzer +    |
|                                  optional Mode A LLM Q&A          |
|  - services/http_api.py        : REST API, PDF proxy, XLSX export |
+---------------------------------+---------------------------------+
                                  |
                                  v  (http://127.0.0.1:8000)
+-------------------------------------------------------------------+
| Frontend Dashboard (apps/web — React 18 + Vite + TypeScript)      |
|  - Discover       : Neutral market catalog & universal filters    |
|  - For You        : 10-pillar EHM Consultancy fit scoring         |
|  - Tender Detail  : Overview, Eligibility, Inline PDF Preview,    |
|                     Timeline, AI Analysis & Ask AI Drawer         |
|  - Profile        : Company capabilities, Track Record & Search   |
|  - Sources        : Portal coverage & health transparency         |
+-------------------------------------------------------------------+
```

### AI Analysis Modes
- **Mode B — Offline Grounded PDF Analyzer (Default, ₹0):** Runs deterministically using `pypdf` extracted NIT/BOQ chunks, SQLite metadata, and EHM Consultancy's 10-pillar scoring rubric — no API key required.
- **Mode A — Optional LLM Q&A:** Automatically activates if an optional `OPENROUTER_API_KEY` (or compatible key) is configured in `.env`, returning cited answers grounded in the indexed `evidence_chunks`.

---

## Quickstart

### 1. Environment Setup (Optional)

```bash
cp .env.example .env
```

`.env` is git-ignored and **completely optional** — leave `OPENROUTER_API_KEY` blank to run 100% locally in Mode B offline mode.

### 2. Python Backend & Pipeline Setup

```bash
python -m venv .venv
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# Install dependencies:
pip install -r requirements.txt
# Or editable install with dev tools:
pip install -e ".[dev]"
```

### 3. Build Frontend Dashboard

```bash
cd apps/web
npm install
npm run build
cd ..
```

### 4. Start Production Server (Dashboard + API)

```bash
python cli.py serve-api --port 8000
```

Then open **`http://localhost:8000`** in your browser. On Windows, you can also run [`start_app.ps1`](start_app.ps1) to start both the API (`8000`) and Vite dev server (`5173`).

### 5. Automated Daily Sync (`11:00 PM`)

Run the incremental sync pipeline manually at any time:

```powershell
powershell -ExecutionPolicy Bypass -File .\sync_daily.ps1
```

This politely fetches fresh listings across active HTTP and headless browser sources, extracts NIT PDFs/evidence chunks for high-fit tenders, builds `data/tenders-index.sqlite` and `apps/web/public/data/index/search-docs.json.gz`, generates the daily EHM briefing, and preserves closed tenders within the 90-day retention window.

---

## Verification & Tests

```bash
# Python backend & scraper tests
python -m pytest -ra

# Frontend tests, typecheck & production bundle
cd apps/web
npm test
npm run typecheck
npm run build
```

---

## Repository Layout

| Path | Purpose |
| --- | --- |
| `cli.py` | Command-line interface (`fetch`, `fetch-browser`, `extract-pdfs`, `build-index`, `cleanup`, `daily-brief`, `serve-api`) |
| `scrapers/` | Portal adapters, HTML compatibility shim, YAML configs, headless collector, PDF extractor, briefing generator |
| `services/` | HTTP API server (`http_api.py`), SQLite tender index (`tender_index.py`), Mode A/B analyzer (`ai_analyzer.py`), Excel export & bid store |
| `apps/web/` | React + Vite + Tailwind + TypeScript web dashboard |
| `packages/` | Shared JSON Schema and core packages |
| `data/` | Company profile templates (`company-profile.json`, `bid-records.json`, `tracked-companies.json`); runtime SQLite DB, raw store & browser profile are git-ignored |
| `tests/` | Python parser, cleanup, briefing, PDF extractor, and AI analyzer unit tests |
| `sync_daily.ps1` | End-to-end daily incremental sync pipeline script |
| `setup_11pm_scheduler.ps1` | Registers the Windows Task Scheduler `11:00 PM` headless sync job |
| `start_app.ps1` | Local launcher for API (`8000`) + dev dashboard (`5173`) |

---

## Author & Repository

- **Author:** Ashutosh Mishra (`ashutoshmishraup78@gmail.com`)
- **Repository:** <https://github.com/ashutosh096/tenderintellio>
