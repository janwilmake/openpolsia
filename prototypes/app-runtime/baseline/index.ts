// Plain Worker returning the same small response as the test app's fetch
// handler: the throughput/latency ceiling for the stateless comparison.
const BODY = '{"ok":true}';

export default {
  async fetch(): Promise<Response> {
    return new Response(BODY, { headers: { "content-type": "application/json" } });
  }
};
