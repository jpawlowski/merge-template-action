// A small JSON client. Reads are repeated after a server error or a rate limit. A write is repeated only after a
// rate limit, which rejects it; after any other failure it may have been stored and would be posted twice.
//
// Redirects are never followed: fetch turns a redirected POST into a GET that succeeds without writing anything,
// and the token belongs to the address it was given for.

export class HttpError extends Error {
  constructor(method, url, status, message) {
    super(`${method} ${url}: ${status} ${message}`);
    this.status = status;
  }
}

export function createClient({
  token,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  async function send(method, url, body) {
    const read = method === "GET" || url.endsWith("/graphql");
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(url, {
        method,
        redirect: "manual",
        headers: {
          accept: "application/json",
          authorization: `token ${token}`,
          "content-type": "application/json",
          "user-agent": "merge-template-action",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.ok) {
        const text = await response.text();
        return { data: text ? JSON.parse(text) : null, headers: response.headers };
      }
      if (response.status >= 300 && response.status < 400) {
        const target = response.headers.get("location");
        throw new HttpError(method, url, response.status, `redirected to ${target}; use the current address and name`);
      }
      const detail = await response.text();
      const reset = response.headers.get("x-ratelimit-remaining") === "0";
      const after = response.headers.get("retry-after");
      // GitHub's secondary limit may come with neither header, only with this wording, and asks for a minute.
      const secondary = response.status === 403 && /rate limit/i.test(detail);
      const limited = response.status === 429 || (response.status === 403 && (after || reset)) || secondary;
      if (attempt >= 4 || !(limited || (read && response.status >= 500))) {
        throw new HttpError(method, url, response.status, detail.slice(0, 300));
      }
      let wait = Number(after) || (reset ? Number(response.headers.get("x-ratelimit-reset")) - Date.now() / 1000 : 0);
      if (secondary && !wait) wait = 60;
      await sleep(Math.min(Math.max(wait, 2 ** attempt), 60) * 1000);
    }
  }

  return {
    get: async (url) => (await send("GET", url)).data,
    post: async (url, body) => (await send("POST", url, body)).data,
    patch: async (url, body) => (await send("PATCH", url, body)).data,
    /** Every page of a list, following the Link header that GitHub, Gitea and Forgejo send. */
    async pages(url, pick = (data) => data) {
      const items = [];
      for (let next = url; next; ) {
        const { data, headers } = await send("GET", next);
        items.push(...pick(data));
        const link = headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
        // Gitea and Forgejo build this link from their configured address, which may not be the one in use.
        // Only its page number is taken, so the token never leaves for another host.
        next = link && Object.assign(new URL(url), { search: new URL(link).search }).href;
      }
      return items;
    },
  };
}
