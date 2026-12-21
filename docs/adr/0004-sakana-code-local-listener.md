# 4. Sakana Code connects to the gateway through a local listener

Status: accepted, 2026-12

## Context

The CLI normally points an agent straight at the gateway, in the agent's own
wire format. It runs no local proxy, translator or daemon for that
([CONTEXT.md](../../CONTEXT.md), "Gateway").

Sakana Code reads its provider key from an environment variable. Sakana
starts other programs during a session, such as Git and the user's editor.
Those programs inherit Sakana's environment. With a direct connection, the
saved ai& key would reach every one of them. Removing the variable from
Sakana's shell commands does not stop this, because Sakana starts some
programs itself.

We considered two options on
[aiand-cli#337](https://github.com/aiandlabs/aiand-cli/pull/337):

1. Keep the direct connection. Sakana gets the saved key and talks straight to
   the gateway.
2. Keep the saved key in aiand. Sakana talks to aiand on the same machine, and
   aiand adds the key and forwards each request to the gateway.

## Decision

Option 2, for Sakana Code only. For the length of one session, aiand listens
on `127.0.0.1` on a random port:

- Sakana gets a random session token. The listener accepts no other token,
  and the token stops working when the session ends.
- The listener serves the signed-in, policy-filtered model list for `/model`.
  It forwards only Responses requests for a model on that list.
- It refuses requests with another `Host` header and requests from a browser.
- It reads at most 64 MiB per request and uploads two requests at a time.
  Answers stream back as they arrive.
- It drops error messages, request IDs and retry delays that contain the
  gateway key. Other streamed events pass through, cleaned only for the
  terminal.
- It closes when Sakana exits. No daemon remains.

Other agents keep the direct connection.

## Consequences

- Sakana is an exception to the "no local proxy" rule. The listener is small
  and lives in `src/agents/sakana/server.ts`.
- Git, editors and other programs Sakana starts can still use the session
  token while the session is open. They cannot use it after Sakana exits, and
  they never see the saved key.
- A login renewal is shared with other requests and commands. Closing the
  session stops only its own wait, never a renewal already sent.
