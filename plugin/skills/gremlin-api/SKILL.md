---
name: gremlin-api
description: Use Gremlin API endpoints that the Gremlin connector's dedicated tools don't cover, such as attacks, scenarios, schedules, failure flags, users or halting experiments. Use when the user asks for Gremlin data or an action that no dedicated Gremlin tool provides.
---

# Gremlin API

The Gremlin connector has dedicated tools for teams, services, dependencies, risks, status checks,
reliability reports and tests, containers, and usage summaries. Use those when they fit. For
anything else, use the API tools.

## 1. Find the endpoint

Call `search_gremlin_api` with a few words describing what you need, and a `tag` to narrow it when
you know the area. Each result gives the endpoint's method, its path in OpenAPI template syntax
(such as `/scenarios/{guid}`), its parameters, its request body schema, and the content types it
responds with. Most endpoints take `teamId` as a query parameter.

## 2. Call it

The tool follows from the method:

- `GET`: `read_gremlin_api`. It cannot change anything.
- `POST`: `create_gremlin_api`. In Gremlin a `POST` is often how an experiment starts.
- `PUT` or `PATCH`: `update_gremlin_api`, with `method` set.
- `DELETE`: `delete_gremlin_api`.

Pass the path as the search returned it, with its variables in `pathParams`, and query string
values in `queryParams`.

Before a write, tell the user the method, the path and what the body changes. The connector asks
the user to confirm any call that can start a chaos experiment. If they decline, the call is not
sent; don't retry it. If the tool's error says the client cannot show the question, the call can't
be made from here: tell the user to make it from a client that can, or in the Gremlin web app.

## 3. Read the result

A successful call returns `{ status, contentType, isJsonBody, body }`. `isJsonBody: false` on a
success is not an error: the body is plain text, such as a bare ID. Summarize the result rather
than pasting it.

A `4xx` is reported as a tool error. Fix the request for a `400` or `404`. For a `403`, tell the
user they lack access to that endpoint, and don't retry. Name the privilege it needs only when the
error or the endpoint's description in the search result says which one.

## Halting everything

`POST /halts` halts all active experiments, not just one test or one team's. Use it only when the
user explicitly asks to halt everything, and say what it does before calling it.
