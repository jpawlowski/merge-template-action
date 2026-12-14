import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "../src/http.js";

function client(...answers) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, ...options });
    const [status, headers = {}, data = []] = answers.shift();
    return new Response(JSON.stringify(data), { status, headers });
  };
  return { calls, ...createClient({ token: "t", fetch, sleep: async () => {} }) };
}

test("a redirected write fails instead of turning into a read", async () => {
  const c = client([301, { location: "https://elsewhere.example.org" }]);
  await assert.rejects(c.post("https://git.example.org/x", {}), /redirected/);
  assert.equal(c.calls[0].redirect, "manual");
});

test("a write is repeated after a rate limit and after nothing else", async () => {
  const limited = client([429, { "retry-after": "1" }], [201]);
  await limited.post("https://api.example.org/x", {});
  assert.equal(limited.calls.length, 2);
  const broken = client([502]);
  await assert.rejects(broken.post("https://api.example.org/x", {}));
  assert.equal(broken.calls.length, 1);
});

test("the next page is asked of the same host", async () => {
  const link = '<http://configured.example.org/api/v1/repos/o/r/releases?limit=50&page=2>; rel="next"';
  const c = client([200, { link }, [1]], [200, {}, [2]]);
  assert.deepEqual(await c.pages("http://forge:3000/api/v1/repos/o/r/releases?limit=50"), [1, 2]);
  assert.equal(c.calls[1].url, "http://forge:3000/api/v1/repos/o/r/releases?limit=50&page=2");
});
