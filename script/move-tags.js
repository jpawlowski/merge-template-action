// Point the moving tags at a new release: v1.4.2 moves v1.4, and v1 too. Below 1.0.0 there is no major tag,
// because every 0.x release may break. A tag only moves forward: a patch for an older line leaves the newer ones
// where they are.
//
// Usage: node script/move-tags.js vX.Y.Z   (reads GITHUB_REPOSITORY, GITHUB_API_URL and GH_TOKEN)

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createClient } from "../src/http.js";

const STABLE = /^v(\d+)\.(\d+)\.(\d+)$/;

const newer = (a, b) => {
  const [x, y] = [a, b].map((tag) => tag.match(STABLE).slice(1).map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

export async function moveTags(tag, env, { fetch, log = console.log } = {}) {
  const [, major, minor] = tag.match(STABLE) ?? [];
  if (major === undefined) {
    log(`${tag} is not a stable release: no moving tag follows it`);
    return;
  }
  const client = createClient({ token: env.GH_TOKEN, fetch });
  const api = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}`;
  const refs = await client.pages(`${api}/git/matching-refs/tags/v?per_page=100`);
  const names = refs.map((r) => r.ref.replace("refs/tags/", ""));
  const released = names.filter((name) => STABLE.test(name)).sort(newer);
  const { sha } = await client.get(`${api}/commits/${tag}`);

  const moving = [`v${major}.${minor}`, ...(Number(major) > 0 ? [`v${major}`] : [])];
  for (const name of moving) {
    const highest = released.filter((other) => other.startsWith(`${name}.`)).at(-1);
    if (highest !== tag) {
      log(`${name} stays: ${highest} is newer than ${tag}`);
    } else if (names.includes(name)) {
      await client.patch(`${api}/git/refs/tags/${name}`, { sha, force: true });
      log(`Moved ${name} to ${tag}`);
    } else {
      await client.post(`${api}/git/refs`, { ref: `refs/tags/${name}`, sha });
      log(`Created ${name} at ${tag}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await moveTags(process.argv[2] ?? "", process.env);
}
