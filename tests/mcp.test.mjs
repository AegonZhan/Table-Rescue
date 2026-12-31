import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';

test('real stdio lifecycle, protocol errors and tool boundaries', { timeout: 30000 }, async t => {
  const child = spawn(process.execPath, ['mcp/server.mjs'], { cwd: new URL('../', import.meta.url), windowsHide: true });
  t.after(() => child.kill());
  const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', c => { stderr += c; });
  let id = 0;
  const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  async function packet() {
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    const reply = JSON.parse(line.value);
    assert.equal(reply.jsonrpc, '2.0');
    return reply;
  }
  async function rpc(method, params, code) {
    send({ method, params, id: ++id });
    const reply = await packet();
    assert.equal(reply.id, id);
    assert.equal(reply.error?.code, code);
    return reply.result;
  }
  async function tool(name, args, fail = false) {
    const result = await rpc('tools/call', { name, arguments: args });
    assert.equal(result.isError, fail, result.content[0].text.slice(0, 200));
    assert.equal(result.content[0].type, 'text');
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.equal(result.structuredContent.data_only, true);
    return result.structuredContent;
  }
  child.stdin.write('{\n');
  assert.equal((await packet()).error.code, -32700);
  child.stdin.write('x'.repeat(8 * 1024 * 1024 + 1) + '\n');
  assert.equal((await packet()).error.code, -32600);
  await rpc('tools/list', {}, -32002);
  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.protocolVersion, '2025-03-26');
  assert.deepEqual(init.capabilities, { tools: {} });
  assert.equal(init.serverInfo.name, 'table-rescue');
  send({ method: 'notifications/initialized' });
  send({ method: 'ignored/notification' });
  assert.deepEqual(await rpc('ping'), {});
  const { tools } = await rpc('tools/list');
  function checkDescriptions(schema, path) {
    for (const [key, property] of Object.entries(schema.properties ?? {})) {
      const label = path + '.' + key;
      assert.equal(typeof property.description, 'string', label);
      assert.ok(property.description.trim(), label);
      checkDescriptions(property, label);
    }
    if (schema.items) checkDescriptions(schema.items, path + '[]');
  }
  for (const tool of tools) checkDescriptions(tool.inputSchema, tool.name);
  assert.deepEqual(tools.map(t => t.name), ['table_rescue_preview', 'table_rescue_full']);
  assert.ok(tools.every(t => t.inputSchema.type === 'object'));
  assert.ok(tools.every(t => !('oneOf' in t.inputSchema) && !('anyOf' in t.inputSchema) && !('allOf' in t.inputSchema)));
  assert.equal(tools[0].annotations?.readOnlyHint, true);
  assert.equal(tools[1].inputSchema.properties.owner_consent.additionalProperties, false);
  assert.equal(tools[1].inputSchema.properties.owner_consent.properties.scope.type, 'string');
  await rpc('unknown', {}, -32601);
  await rpc('tools/call', { name: 'unknown', arguments: {} }, -32602);
  const [a, b] = tools.map(t => t.name);
  const sample_name = 'quarterly_report_multipage.pdf';
  const pdf_base64 = readFileSync(new URL('../samples/poisoned_invoice.pdf', import.meta.url)).toString('base64');
  const p = await tool(a, { sample_name });
  assert.equal(p.tables[0].rows.length, 3);
  assert.equal(p.csv, '');
  assert.deepEqual((await tool(a, {})).tables, p.tables);
  assert.deepEqual(await tool(b, {}), {
    status: 'authorization_required', accepted: ['access_receipt', 'owner_consent'], data_only: true,
  });
  for (const args of [{ sample_name: '' }, { sample_name: '../package.json' }, { sample_name, pdf_base64 },
    { pdf_base64: '!!!' }, { pdf_base64: 'YWJj' }, { pdf_base64: Buffer.alloc(5242881).toString('base64') }])
    await tool(a, args, true);
  await tool(b, { sample_name }, true);
  await tool(b, { sample_name, access_receipt: 'fake' }, true);
  await tool(b, { sample_name, owner_consent: {} }, true);
  const owner_consent = { owner_id: 'test', scope: 'public-data-cleaning', max_tasks_per_day: 1,
    expires_at: new Date(Date.now() + 60000).toISOString() };
  const full = await tool(b, { sample_name, owner_consent });
  assert.deepEqual(full.tables[0].merged_from_pages, [1, 2, 3]);
  assert.ok(full.csv.length > 50);
  const { access_receipt } = full;
  assert.ok((await tool(b, { pdf_base64, access_receipt })).injection_signals.length);
  await tool(b, { sample_name, access_receipt });
  await tool(b, { sample_name, access_receipt }, true);
  await tool(b, { sample_name, owner_consent }, true);
  send({ method: 'ping', id: 'string-id' });
  assert.equal((await packet()).id, 'string-id');
  child.stdin.write('null\n');
  assert.equal((await packet()).error.code, -32600);
  child.stdin.end();
  assert.equal((await lines.next()).done, true);
  assert.equal((await exit)[0], 0, stderr);
  assert.equal(stderr, '');
});
