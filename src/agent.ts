import Anthropic from "@anthropic-ai/sdk";
import type { Composio } from "@composio/core";
import type {
  EndpointDefinition,
  EndpointReport,
  EndpointStatus,
  TestReport,
} from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// LLM client
// ─────────────────────────────────────────────────────────────────────────────

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Extract path parameter names like ["messageId", "eventId"] from a path template */
function extractPathParams(path: string): string[] {
  return (path.match(/\{([^}]+)\}/g) ?? []).map((m) => m.slice(1, -1));
}

/** Redact PII and truncate large responses */
function sanitizeResponse(data: unknown): unknown {
  const raw = JSON.stringify(data, null, 2) ?? "null";
  const truncated =
    raw.length > 2000 ? raw.slice(0, 2000) + "\n...[TRUNCATED]" : raw;
  const redacted = truncated
    .replace(
      /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
      "[EMAIL_REDACTED]"
    )
    .replace(
      /"(emailAddress|email|displayName|name|givenName|familyName|creator|organizer)"\s*:\s*"[^"]*"/gi,
      '"$1": "[REDACTED]"'
    );
  try {
    return JSON.parse(redacted);
  } catch {
    return redacted;
  }
}

/** Determine the app/toolkit from an endpoint path */
function getToolkitFromPath(path: string): string {
  if (path.includes("/gmail/")) return "gmail";
  if (path.includes("/calendar/")) return "googlecalendar";
  // Generic fallback: first path segment after leading slash
  const segments = path.split("/").filter(Boolean);
  return segments[0] ?? "unknown";
}

/**
 * Some Composio toolkits prepend a base path (e.g. googlecalendar prepends /calendar/v3).
 * If proxyExecute returns a 404 with a duplicated path segment, we strip the known prefix
 * and retry. This function detects the prefix to strip.
 */
function detectDuplicatedPrefix(path: string): string | null {
  // Match patterns like /something/v1/ or /something/v2/ or /something/v3/ at the start
  const match = path.match(/^(\/[^/]+\/v\d+)\//);
  return match ? match[1] : null;
}

function stripPrefix(path: string, prefix: string): string {
  if (path.startsWith(prefix)) {
    return path.slice(prefix.length);
  }
  return path;
}

// ─────────────────────────────────────────────────────────────────────────────
// Resolve real connected account IDs
// ─────────────────────────────────────────────────────────────────────────────

async function resolveConnectedAccountIds(
  composio: Composio
): Promise<Map<string, string>> {
  const toolkitToAccountId = new Map<string, string>();
  try {
    const accounts = await composio.connectedAccounts.list({});
    for (const account of accounts.items) {
      if (account.status === "ACTIVE" && account.toolkit?.slug) {
        toolkitToAccountId.set(account.toolkit.slug, account.id);
      }
    }
  } catch (e) {
    console.warn("  Warning: Could not list connected accounts:", (e as Error).message);
  }
  return toolkitToAccountId;
}

function getAccountId(
  path: string,
  toolkitMap: Map<string, string>,
  fallbackId: string
): string {
  const toolkit = getToolkitFromPath(path);
  return toolkitMap.get(toolkit) ?? fallbackId;
}

// ─────────────────────────────────────────────────────────────────────────────
// Phase 1: Build dependency graph using LLM
// ─────────────────────────────────────────────────────────────────────────────

async function buildDependencyMap(
  endpoints: EndpointDefinition[]
): Promise<Record<string, string>> {
  const needsResolution = endpoints.filter(
    (ep) => extractPathParams(ep.path).length > 0
  );
  if (needsResolution.length === 0) return {};

  const slim = endpoints.map((ep) => ({
    tool_slug: ep.tool_slug,
    method: ep.method,
    path: ep.path,
    description: ep.description,
  }));

  try {
    const msg = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 600,
      messages: [
        {
          role: "user",
          content: `You are analyzing API endpoint definitions to find dependencies.

Some endpoints require path parameters (e.g. {messageId}, {eventId}). To get real values
for those parameters you must first call a "list" or "create" endpoint that returns items
containing the needed IDs.

Endpoint list:
${JSON.stringify(slim, null, 2)}

For every endpoint that has path parameters, identify which OTHER endpoint in the list
can supply a valid value for each parameter.

Rules:
- A GET list endpoint (e.g. /messages) that returns a collection provides IDs
  for detail/action endpoints using path params in the same resource path.
- Match by path structure, not by name.
- If no suitable provider exists in the list, omit that endpoint.

Return ONLY a JSON object mapping dependent_tool_slug to provider_tool_slug.
Example: {"GMAIL_GET_MESSAGE": "GMAIL_LIST_MESSAGES"}
No explanation, just the JSON object.`,
        },
      ],
    });

    const text =
      msg.content[0].type === "text" ? msg.content[0].text : "";
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
  } catch (e) {
    console.warn("  LLM dependency map failed, using heuristic fallback:", (e as Error).message);
  }

  // Deterministic fallback: match path params heuristically
  const fallback: Record<string, string> = {};
  const listEndpoints = endpoints.filter(
    (ep) => ep.method === "GET" && extractPathParams(ep.path).length === 0
  );
  for (const ep of needsResolution) {
    // Find a list endpoint whose path is a prefix of this endpoint's base path
    const basePath = ep.path.replace(/\/\{[^}]+\}.*$/, "");
    const provider = listEndpoints.find((le) => le.path === basePath);
    if (provider) {
      fallback[ep.tool_slug] = provider.tool_slug;
    }
  }
  return fallback;
}

// ─────────────────────────────────────────────────────────────────────────────
// Phase 2: Pre-resolve IDs from provider endpoints
// ─────────────────────────────────────────────────────────────────────────────

type IdCache = Map<string, string>;

async function resolveIdsFromProvider(
  composio: Composio,
  provider: EndpointDefinition,
  dependents: EndpointDefinition[],
  accountId: string
): Promise<IdCache> {
  const cache: IdCache = new Map();

  try {
    // Try paths: original, then stripped prefix (handles Composio path duplication)
    const pathsToTry = [provider.path];
    const prefix = detectDuplicatedPrefix(provider.path);
    if (prefix) pathsToTry.push(stripPrefix(provider.path, prefix));

    let result: { status: number; data?: unknown } = { status: 0 };
    for (const tryPath of pathsToTry) {
      try {
        const r = await composio.tools.proxyExecute({
          endpoint: tryPath,
          method: provider.method as "GET",
          connectedAccountId: accountId,
          parameters: [{ in: "query", name: "maxResults", value: "5" }],
        });
        result = r;
        if (r.status >= 200 && r.status < 300) break; // success, stop trying
      } catch (err: unknown) {
        const errMsg = (err as Error).message ?? String(err);
        const sm = errMsg.match(/(\d{3})/);
        result = { status: sm ? parseInt(sm[1]) : 500, data: errMsg };
        // Continue to next path variant
      }
    }

    if (result.status >= 200 && result.status < 300 && result.data) {
      const data = result.data as Record<string, unknown>;
      // Try to extract IDs from the response using LLM
      const neededParams = new Set(
        dependents.flatMap((d) => extractPathParams(d.path))
      );

      try {
        const msg = await anthropic.messages.create({
          model: "claude-sonnet-4-6",
          max_tokens: 400,
          messages: [
            {
              role: "user",
              content: `Extract real IDs from this API response. I need values for these path parameters: ${JSON.stringify([...neededParams])}

API response (truncated):
${JSON.stringify(data).slice(0, 3000)}

Return ONLY a JSON object mapping parameter_name to a real value found in the response.
Example: {"messageId": "18fa23bc4d5e6f78"}
If you cannot find a value for a parameter, omit it. No explanation, just JSON.`,
            },
          ],
        });

        const text = msg.content[0].type === "text" ? msg.content[0].text : "";
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const ids = JSON.parse(jsonMatch[0]) as Record<string, string>;
          for (const [key, value] of Object.entries(ids)) {
            cache.set(key, value);
          }
        }
      } catch {
        // Fallback: try to extract IDs heuristically
        heuristicIdExtraction(data, neededParams, cache);
      }

      // Also try heuristic if LLM didn't find everything
      if (cache.size < neededParams.size) {
        heuristicIdExtraction(data, neededParams, cache);
      }
    }
  } catch (e) {
    console.warn(`  Error pre-resolving from ${provider.tool_slug}:`, (e as Error).message);
  }

  return cache;
}

function heuristicIdExtraction(
  data: Record<string, unknown>,
  neededParams: Set<string>,
  cache: IdCache
): void {
  // Look for arrays of objects with "id" fields
  for (const value of Object.values(data)) {
    if (Array.isArray(value) && value.length > 0 && typeof value[0] === "object") {
      const firstItem = value[0] as Record<string, unknown>;
      if (firstItem.id && typeof firstItem.id === "string") {
        // Map this ID to any needed param that contains "id" (case insensitive)
        for (const param of neededParams) {
          if (!cache.has(param)) {
            cache.set(param, firstItem.id as string);
          }
        }
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Phase 3: Test a single endpoint (one agent instance per endpoint)
// ─────────────────────────────────────────────────────────────────────────────

async function constructRequestBody(
  endpoint: EndpointDefinition
): Promise<Record<string, unknown> | undefined> {
  if (!endpoint.parameters.body || endpoint.parameters.body.fields.length === 0) {
    return undefined;
  }

  const fields = endpoint.parameters.body.fields;

  // Use deterministic body construction — LLM body generation is unreliable for
  // base64 encoding and nested object structures.
  const body: Record<string, unknown> = {};
  for (const field of fields) {
    if (!field.required) continue;
    switch (field.type) {
      case "string":
        if (field.name === "raw") {
          // Base64url-encoded minimal RFC 2822 email
          const email = `To: test@example.com\r\nSubject: API Test\r\nContent-Type: text/plain\r\n\r\nTest message`;
          body[field.name] = Buffer.from(email)
            .toString("base64")
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=+$/, "");
        } else {
          body[field.name] = "test";
        }
        break;
      case "object":
        if (field.name === "message") {
          const email = `To: test@example.com\r\nSubject: API Test Draft\r\nContent-Type: text/plain\r\n\r\nDraft test`;
          body[field.name] = {
            raw: Buffer.from(email)
              .toString("base64")
              .replace(/\+/g, "-")
              .replace(/\//g, "_")
              .replace(/=+$/, ""),
          };
        } else if (field.name === "start" || field.name === "end") {
          const dateTime =
            field.name === "start"
              ? "2026-04-06T10:00:00Z"
              : "2026-04-06T11:00:00Z";
          body[field.name] = { dateTime, timeZone: "UTC" };
        } else {
          body[field.name] = {};
        }
        break;
      case "integer":
        body[field.name] = 1;
        break;
      case "boolean":
        body[field.name] = true;
        break;
      default:
        body[field.name] = "test";
    }
  }
  return Object.keys(body).length > 0 ? body : undefined;
}

function classifyStatus(httpStatus: number, responseData: unknown): EndpointStatus {
  if (httpStatus >= 200 && httpStatus < 300) return "valid";
  if (httpStatus === 404 || httpStatus === 405) return "invalid_endpoint";
  if (httpStatus === 403 || httpStatus === 401) return "insufficient_scopes";

  // Check response body for more specific error signals
  const bodyStr = JSON.stringify(responseData ?? "").toLowerCase();
  if (bodyStr.includes("not found") || bodyStr.includes("does not exist") || bodyStr.includes("unknown")) {
    if (httpStatus === 400) {
      // Some APIs return 400 for non-existent endpoints
      return "invalid_endpoint";
    }
  }
  if (bodyStr.includes("forbidden") || bodyStr.includes("insufficient") || bodyStr.includes("permission")) {
    return "insufficient_scopes";
  }

  return "error";
}

async function classifyWithLLM(
  endpoint: EndpointDefinition,
  httpStatus: number,
  responseData: unknown,
  preliminaryStatus: EndpointStatus
): Promise<{ status: EndpointStatus; summary: string }> {
  try {
    const msg = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 300,
      messages: [
        {
          role: "user",
          content: `Classify this API endpoint test result and write a brief summary.

Endpoint: ${endpoint.method} ${endpoint.path}
Description: ${endpoint.description}
HTTP Status: ${httpStatus}
Preliminary classification: ${preliminaryStatus}
Response (truncated):
${JSON.stringify(responseData).slice(0, 2000)}

Classification options:
- "valid": Endpoint exists and returned 2xx (working correctly)
- "invalid_endpoint": Endpoint does not exist (404, not found, unknown path/method)
- "insufficient_scopes": Endpoint exists but lacks permissions (403, forbidden)
- "error": Something else went wrong (bad request, server error, etc.)

Important: If HTTP status is 2xx, it MUST be "valid". If 404, strongly consider "invalid_endpoint".
If a 400 error message indicates the path/resource itself is unknown (not just bad parameters), classify as "invalid_endpoint".

Return ONLY a JSON object: {"status": "...", "summary": "Brief explanation of why this classification"}
No other text.`,
        },
      ],
    });

    const text = msg.content[0].type === "text" ? msg.content[0].text : "";
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const validStatuses: EndpointStatus[] = [
        "valid",
        "invalid_endpoint",
        "insufficient_scopes",
        "error",
      ];
      if (validStatuses.includes(parsed.status)) {
        return { status: parsed.status, summary: parsed.summary ?? "" };
      }
    }
  } catch {
    // Fall through to deterministic
  }

  return {
    status: preliminaryStatus,
    summary: `HTTP ${httpStatus} — classified as ${preliminaryStatus} based on status code and response pattern.`,
  };
}

async function executeWithRetry(
  composio: Composio,
  path: string,
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
  accountId: string,
  queryParams?: { in: "query" | "header"; name: string; value: string }[],
  body?: Record<string, unknown>
): Promise<{ status: number; data?: unknown; headers?: Record<string, string> }> {
  const buildParams = (ep: string, b?: Record<string, unknown>) => {
    const p: {
      endpoint: string;
      method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
      connectedAccountId: string;
      parameters?: { in: "query" | "header"; name: string; value: string }[];
      body?: Record<string, unknown>;
    } = { endpoint: ep, method, connectedAccountId: accountId };
    if (queryParams && queryParams.length > 0) p.parameters = queryParams;
    if (b) p.body = b;
    return p;
  };

  /** Safely call proxyExecute — returns a result object even on thrown errors */
  async function safeExecute(
    ep: string,
    b?: Record<string, unknown>
  ): Promise<{ status: number; data?: unknown; thrown: boolean }> {
    try {
      const r = await composio.tools.proxyExecute(buildParams(ep, b));
      return { status: r.status, data: r.data, thrown: false };
    } catch (e: unknown) {
      const errMsg = (e as Error).message ?? String(e);
      const sm = errMsg.match(/(\d{3})/);
      return { status: sm ? parseInt(sm[1]) : 500, data: errMsg, thrown: true };
    }
  }

  // Strategy: try multiple paths to maximize chance of success
  // Path variants: original path, and if it has a version prefix, also try without it
  const pathsToTry: string[] = [path];
  const prefix = detectDuplicatedPrefix(path);
  if (prefix) {
    pathsToTry.push(stripPrefix(path, prefix));
  }

  for (const tryPath of pathsToTry) {
    // Try with body first
    const r1 = await safeExecute(tryPath, body);
    if (r1.status >= 200 && r1.status < 300) {
      return { status: r1.status, data: r1.data };
    }

    // If 400 and we had a body, retry without body to see if endpoint exists
    if (r1.status === 400 && body) {
      const r2 = await safeExecute(tryPath);
      if (r2.status >= 200 && r2.status < 300) {
        return { status: r2.status, data: r2.data };
      }
      // If without body gives non-404, the endpoint exists but our request was bad
      if (r2.status !== 404) {
        return { status: r1.status, data: r1.data }; // return original 400
      }
      // 404 without body → try next path variant
      continue;
    }

    // If 404, try next path variant
    if (r1.status === 404) {
      continue;
    }

    // For any other status (403, 401, 200, 500, etc.) return as-is
    return { status: r1.status, data: r1.data };
  }

  // All path variants returned 404 — it's genuinely not found
  // Return the result from the last attempt
  const lastPath = pathsToTry[pathsToTry.length - 1];
  const finalResult = await safeExecute(lastPath, body);
  return { status: finalResult.status, data: finalResult.data };
}

async function testEndpoint(
  composio: Composio,
  endpoint: EndpointDefinition,
  idCache: IdCache,
  toolkitMap: Map<string, string>,
  fallbackAccountId: string,
  availableScopes: string[]
): Promise<EndpointReport> {
  const accountId = getAccountId(endpoint.path, toolkitMap, fallbackAccountId);
  const pathParams = extractPathParams(endpoint.path);

  // Substitute path parameters
  let resolvedPath = endpoint.path;
  let hasUnresolved = false;
  for (const param of pathParams) {
    const value = idCache.get(param);
    if (value) {
      resolvedPath = resolvedPath.replace(`{${param}}`, value);
    } else {
      resolvedPath = resolvedPath.replace(`{${param}}`, `__test_placeholder_${param}__`);
      hasUnresolved = true;
    }
  }

  // Construct request body if needed
  let body: Record<string, unknown> | undefined;
  if (["POST", "PUT", "PATCH"].includes(endpoint.method)) {
    body = await constructRequestBody(endpoint);
  }

  // Build query parameters
  const queryParams = endpoint.parameters.query
    .filter((q) => q.required)
    .map((q) => ({
      in: "query" as const,
      name: q.name,
      value: q.type === "integer" ? "5" : "test",
    }));

  // Execute with smart retry (handles path duplication, body issues, etc.)
  const result = await executeWithRetry(
    composio,
    resolvedPath,
    endpoint.method as "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
    accountId,
    queryParams,
    body
  );

  // Classify the result
  const preliminaryStatus = classifyStatus(result.status, result.data);
  const classification = await classifyWithLLM(
    endpoint, result.status, result.data, preliminaryStatus
  );

  // If we got an error and had unresolved path params, note that
  if (hasUnresolved && classification.status === "error") {
    classification.summary += " (Note: path parameters could not be resolved — result may be inaccurate)";
  }

  const statusLabel = classification.status.padEnd(20);
  console.log(`  [${statusLabel}] ${endpoint.tool_slug}`);

  return {
    tool_slug: endpoint.tool_slug,
    method: endpoint.method,
    path: endpoint.path,
    status: classification.status,
    http_status_code: result.status,
    response_summary: classification.summary,
    response_body: sanitizeResponse(result.data),
    required_scopes: endpoint.required_scopes,
    available_scopes: availableScopes,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

export async function runAgent(params: {
  composio: Composio;
  connectedAccountId: string;
  endpoints: EndpointDefinition[];
}): Promise<TestReport> {
  const { composio, connectedAccountId, endpoints } = params;

  // Resolve real connected account IDs (handles "candidate" → actual IDs)
  console.log("Resolving connected account IDs...");
  const toolkitMap = await resolveConnectedAccountIds(composio);
  console.log(`  Found ${toolkitMap.size} connected account(s): ${[...toolkitMap.entries()].map(([k, v]) => `${k}=${v}`).join(", ")}`);

  // Collect available scopes from connected accounts
  let availableScopes: string[] = [];
  try {
    const accounts = await composio.connectedAccounts.list({});
    for (const account of accounts.items) {
      if (account.status === "ACTIVE" && account.data?.scope) {
        const scopes = (account.data.scope as string).split(" ");
        availableScopes.push(...scopes);
      }
    }
    availableScopes = [...new Set(availableScopes)];
  } catch {
    // Scopes not determinable
  }

  // Phase 1: Build dependency graph
  console.log("\nPhase 1: Building dependency graph with LLM...");
  const depMap = await buildDependencyMap(endpoints);
  console.log("  Dependency map:", JSON.stringify(depMap, null, 2));

  // Phase 2: Pre-resolve IDs from provider endpoints
  const providerSlugs = new Set(Object.values(depMap));
  console.log(`\nPhase 2: Resolving IDs from ${providerSlugs.size} provider endpoint(s)...`);

  const globalIdCache: IdCache = new Map();
  const endpointMap = new Map(endpoints.map((ep) => [ep.tool_slug, ep]));

  for (const slug of providerSlugs) {
    const provider = endpointMap.get(slug);
    if (!provider) continue;

    const dependents = Object.entries(depMap)
      .filter(([_, pSlug]) => pSlug === slug)
      .map(([dSlug]) => endpointMap.get(dSlug)!)
      .filter(Boolean);

    const accountId = getAccountId(provider.path, toolkitMap, connectedAccountId);
    const ids = await resolveIdsFromProvider(composio, provider, dependents, accountId);
    for (const [key, value] of ids) {
      globalIdCache.set(key, value);
      console.log(`  Resolved ${key} = ${value}`);
    }
  }

  // Phase 3: Test all endpoints concurrently
  console.log(`\nPhase 3: Testing all ${endpoints.length} endpoints concurrently...`);

  const results = await Promise.all(
    endpoints.map((ep) =>
      testEndpoint(composio, ep, globalIdCache, toolkitMap, connectedAccountId, availableScopes)
    )
  );

  // Build summary
  const summary = {
    valid: 0,
    invalid_endpoint: 0,
    insufficient_scopes: 0,
    error: 0,
  };
  for (const r of results) {
    summary[r.status]++;
  }

  return {
    timestamp: new Date().toISOString(),
    total_endpoints: endpoints.length,
    results,
    summary,
  };
}
