# Architecture

## Overview

This system validates API endpoints using a three-phase pipeline. The goal is to keep the process generic, reliable, and fast without relying on app-specific logic.

The flow is structured but flexible. It combines LLM reasoning with deterministic fallbacks to ensure consistency across different APIs.

## Pipeline

### Phase 1: Dependency Graph Construction

In the first step, the system analyzes all endpoint definitions using an LLM.

The model looks at each endpoint's method, path, and description to determine relationships between them. For example, an endpoint like `GMAIL_GET_MESSAGE` requires a `messageId`, so the model infers that it depends on `GMAIL_LIST_MESSAGES`.

This is done purely by understanding path patterns. No hardcoded knowledge of specific APIs is used.

### Phase 2: ID Pre-Resolution

Once dependencies are known, the system calls provider endpoints first to fetch real resource IDs.

The LLM extracts useful values such as `messageId` from the response. If the model fails to extract them, a fallback mechanism scans for common patterns like arrays of objects containing `id` fields.

All resolved values are stored in a shared cache so they can be reused later.

### Phase 3: Concurrent Endpoint Testing

After IDs are ready, all endpoints are tested at the same time using `Promise.all`.

Each endpoint runs in its own isolated execution context. It receives the endpoint definition, pulls required IDs from the cache, builds a request body from the schema, and executes the request.

Results are then classified using a combination of deterministic rules and LLM reasoning.

### High-Level Flow

```
runAgent()
  → resolveConnectedAccountIds()     // Map toolkit slugs to real account IDs
  → buildDependencyMap()             // LLM: analyze path-based dependencies
  → resolveIdsFromProvider()         // Call list endpoints, extract IDs
  → Promise.all(testEndpoint(...))   // Test all endpoints concurrently
  → Assemble TestReport
```

## Dependency Resolution

Dependencies are handled dynamically with no app-specific assumptions.

The LLM first identifies relationships by analyzing path structures. It understands patterns like `/messages/{messageId}` requiring data from `/messages`.

If the LLM fails, a fallback mechanism removes path parameters and matches endpoints based on their base path.

For ID extraction, the LLM is used first. If needed, a heuristic scans responses for common structures such as objects containing an `id` field.

If no ID can be resolved, a placeholder value like `__test_placeholder_<param>__` is used. This intentionally triggers a 404 response, which helps differentiate between missing data and invalid endpoints.

## Avoiding False Negatives

Incorrectly marking a valid endpoint as invalid is the most critical failure to avoid. The system uses several safeguards:

**Path retry logic** handles cases where API platforms duplicate version prefixes in the URL. For example, Composio's proxy for Google Calendar prepends `/calendar/v3`, so a path like `/calendar/v3/calendars/primary/events` becomes `/calendar/v3/calendar/v3/calendars/primary/events`. When a request returns 404 and a duplicated prefix is detected, the system retries with the prefix stripped. This is done generically by detecting `/prefix/vN/` patterns — not hardcoded to any specific API.

**Body retry logic** is applied to write requests. If a POST/PUT/PATCH fails with a 400, it is retried without a body. If the retry returns 404, the endpoint genuinely doesn't exist. If it returns a different error, the endpoint exists but our body was wrong — an important distinction.

**Deterministic body construction** builds request payloads from parameter schemas instead of relying on LLM generation. This ensures correctness for structured formats like base64url-encoded RFC 2822 emails and nested datetime objects, which LLMs tend to get wrong.

**Graceful degradation** is a core principle: every LLM call has a deterministic fallback. If the LLM fails to build the dependency map, a heuristic path-matching algorithm takes over. If ID extraction fails, placeholder values are used. If classification fails, HTTP status codes are used directly. An LLM outage never crashes a run.

## Connected Account Resolution

The runner passes a user ID (`"candidate"`) as the connected account identifier, but Composio's `proxyExecute` requires the actual connected account ID (e.g., `ca_8O0r0j2w3J2w`). The agent resolves this by listing all connected accounts on startup and building a map from toolkit slug (e.g., `gmail`, `googlecalendar`) to the real account ID. Each endpoint is routed to the correct account based on its path.

## Classification Logic

Classification happens in two steps.

**Step 1 — Deterministic Rules (always enforced):**

| HTTP Status | Classification |
|---|---|
| 2xx | `valid` |
| 404, 405 | `invalid_endpoint` |
| 401, 403 | `insufficient_scopes` |
| Other | Check response body for keywords, then `error` |

**Step 2 — LLM Refinement:**

The LLM reviews the response details and can adjust the classification when the response body contradicts the status code. For example, if a 400 response indicates that the path itself does not exist (rather than bad parameters), it can be reclassified as `invalid_endpoint`.

The model also generates a human-readable summary explaining why the endpoint was classified that way — not just restating the status code.

## Tradeoffs

Several design decisions were made to prioritize reliability and speed:

**Deterministic bodies over LLM-generated bodies.** Request bodies are built from schemas using hardcoded type logic. This sacrifices flexibility for unknown API formats but eliminates a class of false negatives caused by malformed LLM output (e.g., incorrect base64 encoding).

**Sequential ID resolution, concurrent testing.** Provider endpoints must complete before dependents can run. This adds 1–2 seconds of latency but guarantees all path parameters are available.

**Claude Sonnet 4.6 for all LLM calls.** Provides strong reasoning for dependency analysis, ID extraction, and result classification while maintaining fast response times. Total LLM calls per run: ~19 (1 dependency map + 2 ID extractions + 16 classifications).

**Multi-path retry over single-attempt.** Each endpoint may be tried with multiple path variants (original + prefix-stripped). This adds extra API calls but significantly reduces false negatives caused by platform-level URL rewriting.

## Future Improvements

With more time, the following improvements would strengthen the system:

**LLM body construction with validation.** Use the LLM to generate request bodies, validate them against the parameter schema before sending, and retry with feedback if validation fails. This would handle unknown API formats more flexibly while maintaining reliability.

**Parallel provider resolution.** Currently provider endpoints are called sequentially. Independent providers (e.g., Gmail list and Calendar list) could run in parallel, shaving 1–2 seconds off total execution time.

**Pre-call scope prediction.** Cross-reference the connected account's available OAuth scopes against each endpoint's required scopes before making the API call. This would allow confident `insufficient_scopes` classification without needing to hit the endpoint.

**Adaptive retry strategies.** If an endpoint returns 400, try different query parameter combinations or minimal/maximal body variants before giving up. This would reduce the number of valid endpoints misclassified as errors.

**Cross-endpoint learning.** After testing a few endpoints from the same API, infer patterns (error message format, authentication style, URL conventions) and apply them to remaining endpoints. This could catch more false negatives but requires careful isolation to avoid cross-contamination.

## Architecture Pattern

The system follows an **orchestrator + parallel agents** pattern.

The `runAgent` function acts as the central coordinator. It plans execution, resolves dependencies, prepares data, dispatches endpoint tests, and aggregates results.

Each endpoint test runs as an independent agent. It handles request construction, execution, retries, and classification on its own. Failures in one agent have no impact on others.

This design provides strong isolation, full parallelism, and generalizability — every agent follows the same logic regardless of the API being tested.

**Why not a single sequential agent?** A sequential agent could learn patterns across endpoints (e.g., "this API always returns errors in format X"). But it would be slower, more fragile, and harder to scale. For a validation tool that needs to handle thousands of endpoints across hundreds of apps, speed and independence matter more than cross-endpoint learning.
