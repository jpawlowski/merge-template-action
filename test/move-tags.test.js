import assert from "node:assert/strict";
import { test } from "node:test";
import { moveTags } from "../script/move-tags.js";

async function moved(tag, existing) {
  const writes = [];
  const fetch = async (url, { method, body }) => {
    if (method !== "GET") writes.push(`${method} ${JSON.parse(body).ref?.slice(10) ?? url.split("/").at(-1)}`);
    const data = url.includes("matching-refs") ? existing.map((name) => ({ ref: `refs/tags/${name}` })) : { sha: "s" };
    return new Response(JSON.stringify(data));
  };
  await moveTags(tag, { GITHUB_REPOSITORY: "owner/repo" }, { fetch, log: () => {} });
  return writes;
}

test("creates minor and major tags with a first stable release", async () => {
  assert.deepEqual(await moved("v1.0.0", ["v1.0.0"]), ["POST v1.0", "POST v1"]);
});

test("moves them forward, comparing versions as numbers", async () => {
  assert.deepEqual(await moved("v1.10.0", ["v1.9.0", "v1.10.0", "v1.10", "v1"]), ["PATCH v1.10", "PATCH v1"]);
});

test("a patch for an older line leaves the major tag alone", async () => {
  assert.deepEqual(await moved("v1.4.1", ["v1.4.1", "v1.5.0", "v1.4", "v1"]), ["PATCH v1.4"]);
});

test("there is no major tag before 1.0.0, and pre-releases move nothing", async () => {
  assert.deepEqual(await moved("v0.1.0", ["v0.1.0"]), ["POST v0.1"]);
  assert.deepEqual(await moved("v1.0.0-rc.1", []), []);
});
