const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const path = require('node:path');

(async () => {
  const worker = (await import(pathToFileURL(path.join(__dirname, 'worker.mjs')))).default;
  const url = 'https://discord.com/api/webhooks/' + '123456789012345678/' + 'abcdefghijklmnopqrstuvwxyz0123456789';
  const env = {DISCORD_WEBHOOK_URL:url, CLIENT_LIMIT:{limit:async () => ({success:true})}, TOTAL_LIMIT:{limit:async () => ({success:true})}};
  const request = (method='POST', body) => new Request('https://example.workers.dev/send', {method, headers:{'CF-Connecting-IP':'192.0.2.1'}, ...(body ? {body} : {})});
  let calls = [];
  global.fetch = async (target, options) => { calls.push({target, options}); return new Response(null, {status:204}); };
  assert.equal((await worker.fetch(request('GET'), env)).status, 405);
  assert.equal((await worker.fetch(request('POST', '{"content":"other"}'), env)).status, 204);
  assert.deepEqual(JSON.parse(calls[0].options.body), {content:'<@853139933760847873> くろのいは見損なわれました', allowed_mentions:{parse:[], users:['853139933760847873']}});
  assert.equal(calls[0].target, url);
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal((await worker.fetch(request(), {...env, CLIENT_LIMIT:{limit:async () => ({success:false})}})).status, 429);
  const rateFailure = await worker.fetch(request(), {...env, CLIENT_LIMIT:{limit:async () => { throw new Error('unavailable'); }}});
  assert.equal(rateFailure.status, 503);
  assert.equal(rateFailure.headers.get('X-Relay-Stage'), 'rate-limit');
  assert.equal((await worker.fetch(request(), {...env, DISCORD_WEBHOOK_URL:'https://example.com/'})).status, 503);
  assert.equal(calls.length, 1);
  console.log('PASS: fixed message, method, rate limit and webhook validation');
})().catch(error => { console.error(error); process.exitCode = 1; });
