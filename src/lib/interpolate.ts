// ---------------------------------------------------------------------------
// Step config interpolation (phase 4): {{ secrets.NAME }} and
// {{ input.path.to.field }} placeholders in step config strings, resolved
// at execution time only. The ledger keeps the raw config with its
// placeholders, so no secret value is ever stored, and the run input is
// recorded once, on the run row, not copied into every step.
//
// One pass, both kinds: a substituted value is never re-scanned. That is
// the security property that matters here. The run input often comes from
// a webhook caller, so if input were substituted first and the result
// scanned again for secret references, a payload containing the literal
// text {{ secrets.API_KEY }} would pull the secret into the request.
// Single-pass replacement makes that impossible by construction: text
// that arrives as a value stays a value.
//
// Rendering: strings as themselves, numbers and booleans via String(),
// null as "null", objects and arrays as JSON. A missing input path
// throws naming the path, exactly like an unknown secret: the step fails
// once and is not retried, because the input will not change between
// attempts. Path segments are [A-Za-z0-9_]+, so array indexes work
// (input.items.0.id) and keys containing other characters cannot be
// addressed. {{ input }} alone renders the whole input.
// ---------------------------------------------------------------------------

const REF_RE =
  /\{\{\s*(?:secrets\.([A-Za-z0-9_]+)|input((?:\.[A-Za-z0-9_]+)*))\s*\}\}/g;

function renderInputValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * Resolve an input path (dot-separated, empty means the whole input).
 * Only own properties count: {{ input.constructor }} is a missing path,
 * not a leak of the prototype chain. Throws naming the path when any
 * segment is absent or the walk hits a non-object.
 */
function resolveInputPath(input: unknown, path: string): unknown {
  if (path === '') return input;
  let cur: unknown = input;
  for (const seg of path.slice(1).split('.')) {
    if (
      cur === null ||
      typeof cur !== 'object' ||
      !Object.prototype.hasOwnProperty.call(cur, seg)
    ) {
      throw new Error(
        `unknown input path "input${path}": the run input has no such field`,
      );
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * Deep-walk a step config (or any JSON value) and replace every
 * {{ secrets.NAME }} and {{ input.path }} reference in its strings.
 * Object keys are not interpolated, only values. Throws naming the
 * missing secret or input path; a secret value is never in the error.
 */
export function interpolateConfig(
  value: unknown,
  ctx: { secrets: Map<string, string>; input: unknown },
): unknown {
  if (typeof value === 'string') {
    return value.replace(
      REF_RE,
      (_match, secretName: string | undefined, inputPath: string | undefined) => {
        if (secretName !== undefined) {
          const secret = ctx.secrets.get(secretName);
          if (secret === undefined) {
            throw new Error(
              `unknown secret "${secretName}": no secret with that name is stored for this workflow`,
            );
          }
          return secret;
        }
        return renderInputValue(resolveInputPath(ctx.input, inputPath ?? ''));
      },
    );
  }
  if (Array.isArray(value)) {
    return value.map((v) => interpolateConfig(v, ctx));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // defineProperty, not assignment: a "__proto__" key in the config
      // is data to carry through, not a prototype to set (assignment
      // would silently drop it from the outgoing body).
      Object.defineProperty(out, k, {
        value: interpolateConfig(v, ctx),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}
