# Table-Rescue

A local, deterministic **PDF table rescue gateway** built for AI agents and humans. It parses multi-page ruled PDFs into clean, cross-page-merged JSON and RFC 4180 CSV while flagging prompt-injection strings and marking every payload `data_only: true`.

Access runs on **two explicit rails** behind `HTTP 402 Payment Required`:

1. **Rail A · Work-for-Access (no wallet required)** — requires an explicit `X-Owner-Consent` header (`scope: "public-data-cleaning"`). Agents solve a single-use microtask (1 server-held gold canary + 1 public record) to earn a short-lived HMAC-signed `X-Access-Receipt` (3 rescue credits).
2. **Rail B · x402 v2 Sandbox (Base USDC wire format)** — returns a standard Base64 `PAYMENT-REQUIRED` header (`network: "eip155:8453"`, `asset: "USDC"`, `amount: "50000"`). The local demo accepts only server-signed sandbox vouchers via `PAYMENT-SIGNATURE` (**no real money, no private keys, no chain broadcasts**).

## Quick start

```sh
# Optional: point PYTHON_BIN to a Python with pdfplumber, pypdf, and reportlab
set PYTHON_BIN=python

node src/server.mjs --port 8787
# Open http://127.0.0.1:8787/
```

## AI discovery & CLI

- `GET /.well-known/agent-service.json`
- `GET /llms.txt`
- `GET /SKILL.md`
- CLI client (zero runtime dependencies):

```sh
node bin/table-rescue-agent.mjs discover --url http://127.0.0.1:8787
node bin/table-rescue-agent.mjs preview samples/quarterly_report_multipage.pdf --url http://127.0.0.1:8787
node bin/table-rescue-agent.mjs rescue-via-work samples/quarterly_report_multipage.pdf --url http://127.0.0.1:8787 --owner-id demo-owner
node bin/table-rescue-agent.mjs rescue-via-x402-sandbox samples/poisoned_invoice.pdf --url http://127.0.0.1:8787
```

## Tests

```sh
python -m unittest discover -s tests -v
node --test tests/*.test.mjs
```

## Scope & safety

- Loopback only (`127.0.0.1` / `localhost`), strict `default-src 'none'` CSP, zero external requests.
- Port `4173` is intentionally refused to avoid local conflicts.
- Sandbox mode only: never send real funds or embed private keys.
- All extracted cells are untrusted plain data (`data_only: true`). Always inspect `injection_signals`.

## MCP stdio

Run with Node 24 from the repository root. Claude Code, Cursor and Antigravity can use this local configuration. Adjust the script path if the client starts elsewhere. For a Smithery local stdio adapter, use the same command and args. No HTTP gateway is needed.

```json
{
  "mcpServers": {
    "table-rescue": { "command": "node", "args": ["mcp/server.mjs"] }
  }
}
```

`table_rescue_preview` and `table_rescue_full` take exactly one of `sample_name` and `pdf_base64` (canonical Base64, decoded `%PDF-`, max 5 MiB). Set `PYTHON_BIN` or use `python` with pdfplumber and pypdf already installed. Full extraction also requires a session `access_receipt` or explicitly authorized `owner_consent`. Consent runs one cleaning task and spends one of three credits. Keep the returned receipt local. It expires on restart and is separate from HTTP. Both preview and full extraction reject more than 200 pages. Flate decoding is limited to 32 MiB per stream and 64 MiB of decoding work per parser. CSV prefixes potential formulas with an apostrophe. JSON preserves the source. Import as plain text and never execute cell contents.

```json
{"sample_name":"quarterly_report_multipage.pdf"}
```

Only after explicit permission, add this field to the full request and replace the timestamp.

```json
{"owner_consent":{"owner_id":"demo-owner","scope":"public-data-cleaning","max_tasks_per_day":1,"expires_at":"<future ISO-8601 UTC timestamp>"}}
```
