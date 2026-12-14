function validWebhook(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'discord.com' && !url.port && !url.username && !url.password && !url.search && !url.hash && /^\/api\/webhooks\/\d{15,25}\/[A-Za-z0-9_-]{20,}$/.test(url.pathname);
  } catch { return false; }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/send') return new Response('Not found', {status:404});
    if (request.method !== 'POST') return new Response('Method not allowed', {status:405, headers:{Allow:'POST'}});
    const ip = request.headers.get('CF-Connecting-IP');
    if (!ip) return new Response('Unavailable', {status:503});
    if (!validWebhook(env.DISCORD_WEBHOOK_URL)) return new Response('Unavailable', {status:503});
    let perClient, overall;
    try {
      [perClient, overall] = await Promise.all([
        env.CLIENT_LIMIT.limit({key:ip}),
        env.TOTAL_LIMIT.limit({key:'send'})
      ]);
    } catch (error) {
      console.error('Rate limit failed:', error && error.name ? error.name : 'Error');
      return new Response('Service unavailable', {status:503, headers:{'X-Relay-Stage':'rate-limit'}});
    }
    if (!perClient.success || !overall.success) return new Response('Too many requests', {status:429});
    try {
      const response = await fetch(env.DISCORD_WEBHOOK_URL, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({content:'<@853139933760847873> くろのいは見損なわれました', allowed_mentions:{parse:[], users:['853139933760847873']}}),
        redirect:'error', signal:AbortSignal.timeout(10000)
      });
      if (response.status === 429) return new Response('Too many requests', {status:429});
      return response.ok ? new Response(null,{status:204}) : new Response('Delivery failed',{status:502, headers:{'X-Upstream-Status':String(response.status)}});
    } catch (error) {
      console.error('Discord delivery failed:', error && error.name ? error.name : 'Error');
      const type = error && ['TimeoutError','AbortError','TypeError'].includes(error.name) ? error.name : 'other';
      return new Response('Delivery failed', {status:502, headers:{'X-Delivery-Error':type}});
    }
  }
};
