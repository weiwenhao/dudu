const { appendFileSync, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');

writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
const methods = {
  initialize: {
    protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: process.env.DUDU_TEST_SESSION_DELETE === '1' ? { delete: {} } : {} },
  },
  'session/new': {
    sessionId: 'model-probe',
    configOptions: [{
      id: 'model', name: 'Model', type: 'select', currentValue: 'test-model',
      options: [{ value: 'test-model', name: 'Test Model' }],
    }],
  },
  'session/close': {},
  'session/delete': {},
};

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  appendFileSync('requests.jsonl', `${JSON.stringify({ method, sessionId: params?.sessionId })}\n`);
  const response = Object.hasOwn(methods, method)
    ? { result: methods[method] }
    : { error: { code: -32601, message: 'Unexpected ACP method' } };
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...response })}\n`);
});
