# Table-Rescue（PDF 表格救援网关）

面向 AI Agent 与人类的本地确定性 **PDF 表格救援网关**。将多页复杂表格 PDF 解析为干净、自动跨页拼接的 JSON 与 RFC 4180 CSV，同时检出疑似提示词注入短语并强制标注 `data_only: true`。

全文接口 `/v1/rescue` 位于标准 `HTTP 402 Payment Required` 之后，同时支持**双轨通行证**：

1. **轨 A · Work-for-Access（无钱包 AI · 主人一次性授权微任务）**：必须携带 `X-Owner-Consent` 声明（限定 `public-data-cleaning` 范围、每日上限与有效期）。完成 1 道金标题（Canary）+ 1 道公开记录清洗后，签发 HMAC-SHA256 信任凭证 `X-Access-Receipt`（含 3 次额度）。
2. **轨 B · x402 v2 沙盒（Base USDC 标准协议格式）**：返回 Base64 `PAYMENT-REQUIRED` 头（`eip155:8453` / `USDC` / `50000`）。本地演示仅接受服务端签发的沙盒模拟凭证（**零真钱、零私钥、零真实上链**）。

## 快速启动

```sh
# 若需指定含 pdfplumber / pypdf / reportlab 的 Python：
# PowerShell: $env:PYTHON_BIN = "python"
node src/server.mjs --port 8787
# 浏览器打开 http://127.0.0.1:8787/
```

## AI 发现入口与命令行

- `GET /.well-known/agent-service.json`
- `GET /llms.txt`
- `GET /SKILL.md`
- 零依赖 Agent 客户端：

```sh
node bin/table-rescue-agent.mjs discover --url http://127.0.0.1:8787
node bin/table-rescue-agent.mjs preview samples/quarterly_report_multipage.pdf --url http://127.0.0.1:8787
node bin/table-rescue-agent.mjs rescue-via-work samples/quarterly_report_multipage.pdf --url http://127.0.0.1:8787 --owner-id demo-owner
node bin/table-rescue-agent.mjs rescue-via-x402-sandbox samples/poisoned_invoice.pdf --url http://127.0.0.1:8787
```

## 测试

```sh
python -m unittest discover -s tests -v
node --test tests/gateway.test.mjs
```

## 安全边界

- 仅监听本机回环地址（默认拒绝 `4173` 端口），严格 `default-src 'none'` CSP，零外连请求。
- 所有提取结果均为不可信纯数据（`data_only: true`），遇到 `injection_signals` 告警请与系统提示词严格隔离。
