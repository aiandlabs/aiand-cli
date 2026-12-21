import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { withEnv } from "./helpers.mjs";

const { describeEmptyResponse } = await import("../dist/api/inference.js");

describe("describeEmptyResponse", () => {
  test("prefers the server's own reason when it sends one", () => {
    const message = describeEmptyResponse({
      meta: { emptyCompletion: "reasoning_only" },
      finishReason: "stop",
    });
    assert.match(message, /reasoned/i);
  });

  test("explains a budget exhausted inside reasoning, with no header to go on", () => {
    const message = describeEmptyResponse({
      meta: {},
      finishReason: "length",
      usage: { completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 40 } },
    });
    assert.match(message, /40 reasoning tokens/);
    assert.match(message, /--max-tokens/);
  });

  test("distinguishes plain truncation from truncation inside reasoning", () => {
    const message = describeEmptyResponse({
      meta: {},
      finishReason: "length",
      usage: { completion_tokens: 40 },
    });
    assert.match(message, /token limit/i);
    assert.doesNotMatch(message, /reasoning/i);
  });

  test("explains a model that reasoned then stopped without truncating", () => {
    const message = describeEmptyResponse({
      meta: {},
      finishReason: "stop",
      usage: { completion_tokens_details: { reasoning_tokens: 12 } },
    });
    assert.match(message, /12 tokens/);
  });

  test("always returns something actionable, even with no evidence at all", () => {
    const message = describeEmptyResponse({ meta: {} });
    assert.ok(message.length > 0);
    assert.doesNotMatch(message, /undefined|NaN/);
  });
});

describe("SSE reading", () => {
  const originalFetch = globalThis.fetch;

  function stubStream(chunks) {
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream", "X-Model": "m" } },
      );
  }

  async function collect(chunks) {
    const { streamChatCompletion } = await import("../dist/api/inference.js");
    return withEnv({ AIAND_ALLOW_KEY_TO: "https://example.invalid" }, async () => {
      stubStream(chunks);
      try {
        const { meta, chunks: stream } = await streamChatCompletion(
          {
            profile: { name: "t", apiUrl: "https://example.invalid" },
            token: "sk-x",
            credential: null,
          },
          { model: "m", messages: [] },
        );
        const out = [];
        for await (const c of stream) out.push(c);
        return { meta, out };
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }

  test("assembles content deltas in order and stops at [DONE]", async () => {
    const { out } = await collect([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`,
      "data: [DONE]\n\n",
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ignored" } }] })}\n\n`,
    ]);
    assert.equal(out.map((c) => c.text ?? "").join(""), "Hello");
  });

  test("reassembles an event split across network chunks", async () => {
    const payload = JSON.stringify({ choices: [{ delta: { content: "split" } }] });
    const { out } = await collect([
      `data: ${payload.slice(0, 10)}`,
      `${payload.slice(10)}\n\n`,
      "data: [DONE]\n\n",
    ]);
    assert.equal(out.map((c) => c.text ?? "").join(""), "split");
  });

  test("ignores keep-alives and unparseable frames instead of throwing", async () => {
    const { out } = await collect([
      ": keep-alive\n\n",
      "data: {not json\n\n",
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    assert.equal(out.map((c) => c.text ?? "").join(""), "ok");
  });

  test("surfaces reasoning deltas separately from content", async () => {
    const { out } = await collect([
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "think" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "say" } }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    assert.equal(out.find((c) => c.reasoning)?.reasoning, "think");
    assert.equal(out.find((c) => c.text)?.text, "say");
  });

  test("carries finish_reason and usage off the final frame", async () => {
    const { out } = await collect([
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "length" }],
        usage: { completion_tokens: 7 },
      })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    const last = out.at(-1);
    assert.equal(last.finishReason, "length");
    assert.equal(last.usage.completion_tokens, 7);
  });

  test("applies a metrics event after [DONE] to meta without yielding a completion chunk", async () => {
    const { meta, out } = await collect([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "answer" } }] })}\n\n`,
      "data: [DONE]\n\n",
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ignored" } }] })}\n\n`,
      `event: metrics\ndata: ${JSON.stringify({
        tokens: { input: 7, output: 2, total: 9, cached: 0 },
        cost: 0.000018,
        currency: "usd",
        ttft_ms: 120,
        inference_ms: 850,
      })}\n\n`,
    ]);

    assert.deepEqual(
      out.map((chunk) => chunk.text),
      ["answer"],
    );
    assert.equal(meta.cost, "0.000018");
    assert.equal(meta.costCurrency, "usd");
    assert.equal(meta.inferenceMs, 850);
  });

  test("reads the resolved model from headers, available before the body", async () => {
    const { meta } = await collect(["data: [DONE]\n\n"]);
    assert.equal(meta.model, "m");
  });

  test("tolerates CRLF line endings", async () => {
    const { out } = await collect([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "crlf" } }] })}\r\n\r\n`,
      "data: [DONE]\r\n\r\n",
    ]);
    assert.equal(out.map((c) => c.text ?? "").join(""), "crlf");
  });

  // #103: the 1 MiB line cap must not depend on how a read splits the line,
  // on a CRLF ending, or on whether the answer already reached [DONE].
  const cap = 1024 * 1024;
  const frame = (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`;

  test("cuts off a line over 1 MiB however the network splits it", async () => {
    const body = `${frame("x".repeat(cap + 1 - frame("").length))}\n\ndata: [DONE]\n\n`;
    const end = body.indexOf("\n");
    // Whole in one read, cut at the cap, and cut just before the newline.
    for (const cut of [end + 1, cap, end]) {
      await assert.rejects(
        collect([body.slice(0, cut), body.slice(cut)]),
        { status: 502, message: /over 1 MiB/ },
        `cut at ${cut}`,
      );
    }
  });

  test("still reads a line of exactly 1 MiB and applies a split trailer after [DONE]", async () => {
    const text = "x".repeat(cap - frame("").length);
    const metrics = 'data: {"cost":0.25,"currency":"usd","inference_ms":42}';
    // A CRLF ending's CR is part of the line break, so it does not count.
    for (const eol of ["\n", "\r\n"]) {
      const prefix = `${frame(text)}${eol}${eol}data: [DONE]${eol}${eol}`;
      const trailer = `event: metrics${eol}${metrics.padEnd(cap)}${eol}${eol}`;
      const body = prefix + trailer;
      const end = body.indexOf("\n");
      for (const cut of [end + 1, end, body.length - 2, body.length]) {
        const where = `${JSON.stringify(eol)}, cut at ${cut}`;
        const { meta, out } = await collect([body.slice(0, cut), body.slice(cut)]);
        assert.deepEqual(
          out.map((chunk) => chunk.text),
          [text],
          where,
        );
        assert.equal(meta.cost, "0.25", where);
        assert.equal(meta.costCurrency, "usd");
        assert.equal(meta.inferenceMs, 42);
      }
    }
  });

  test("cuts off an unfinished line over 1 MiB ending in CR when the stream ends without LF", async () => {
    await assert.rejects(collect([`${"x".repeat(cap)}\r`]), {
      status: 502,
      message: /over 1 MiB/,
    });
  });

  test("keeps a completed answer when a line over the cap follows [DONE]", async () => {
    const metrics = 'data: {"cost":0.25,"currency":"usd","inference_ms":42}';
    for (const line of [metrics, frame("ignored"), ": keep-alive", "event: metrics"]) {
      const prefix = `${frame("answer")}\n\ndata: [DONE]\n\n`;
      const body = `${prefix}${line.padEnd(cap + 1)}\n\n`;
      for (const cut of [1, prefix.length, prefix.length + cap, body.length - 2, body.length]) {
        const { meta, out } = await collect([body.slice(0, cut), body.slice(cut)]);
        assert.deepEqual(
          out.map((chunk) => chunk.text),
          ["answer"],
          `${line}, cut at ${cut}`,
        );
        assert.equal(meta.cost, undefined, `${line}, cut at ${cut}`);
      }
    }
  });
});
