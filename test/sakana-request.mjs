import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { Readable } from "node:stream";

// Use the same HTTP headers as the native client. Node's fetch adds browser
// metadata and replaces a supplied Host with the host from the URL.
export async function sakanaRequest(url, { method, headers, body, signal } = {}) {
  assert.equal(new URL(url).hostname, "127.0.0.1");
  const req = request(url, { method, headers, signal });
  const response = once(req, "response");
  req.end(body);
  const [res] = await response;
  const { statusCode: status } = res;
  const bodyless = method === "HEAD" || [204, 205, 304].includes(status);
  if (bodyless) res.resume();
  return new Response(bodyless ? null : Readable.toWeb(res), { status, headers: res.headers });
}
