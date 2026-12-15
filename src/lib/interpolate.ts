// ---------------------------------------------------------------------------
// Step config interpolation (phase 4): {{ secrets.NAME }},
// {{ input.path.to.field }}, and {{ steps.stepId.path }} placeholders in
// step config strings, resolved at execution time only. The ledger keeps
// the raw config with its placeholders, so no secret value is ever stored,
// the run input is recorded once on the run row, and a step output is
// recorded once on its own ledger row, not copied into every consumer.
//
// One pass, all kinds: a substituted value is never re-scanned. That is
// the security property that matters here. The run input often comes from
// a webhook caller and a step output often comes from a downstream API,
// so if either were substituted first and the result scanned again for
// secret references, a value containing the literal text
// {{ secrets.API_KEY }} would pull the secret into the request.
// Single-pass replacement makes that impossible by construction: text
// that arrives as a value stays a value.
//
// Rendering: strings as themselves, numbers and booleans via String(),
// null as "null", objects and arrays as JSON. A missing input path, a
// missing step output, or a missing path inside one throws naming the
// reference, exactly like an unknown secret: the step fails once and is
// not retried, because none of those change between attempts. Path
// segments are [A-Za-z0-9_]+, so array indexes work (input.items.0.id,
// steps.fetch.bodyJson.items.0.id) and keys containing other characters
// cannot be addressed. Step ids in a reference may also carry hyphens.
// {{ input }} alone renders the whole input, {{ steps.fetch }} the whole
// recorded output of that step.
//
// Step outputs are the scrubbed outputs: the executor redacts secret
// values before an output reaches the ledger or this module, so a
// downstream that echoes a secret back hands later steps [redacted],
// never the value. A producer that was skipped has no output: reading it
// fails naming the skip, unless the consumer's own if condition skips it
// first, which is the author saying the value is optional.
// ---------------------------------------------------------------------------

const REF_RE =
  /\{\{\s*(?:secrets\.([A-Za-z0-9_]+)|steps\.([A-Za-z0-9_-]+)((?:\.[A-Za-z0-9_]+)*)|input((?:\.[A-Za-z0-9_]+)*))\s*\}\}/g;

export interface InterpolateContext {
  secrets: Map<string, string>;
  input: unknown;
  /** Succeeded step outputs by step id, already scrubbed of secrets. */
  outputs?: Map<string, unknown>;
  /** Step ids recorded skipped, so a read can name the skip. */
  skippedSteps?: Set<string>;
}

function renderValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * Walk a dot path (leading dot, empty means the whole value) over own
 * properties only: {{ input.constructor }} is a missing path, not a leak
 * of the prototype chain. Returns undefined when any segment is absent
 * or the walk hits a non-object. JSON values never contain undefined, so
 * undefined unambiguously means missing.
 */
function walkPath(root: unknown, path: string): unknown {
  let cur: unknown = root;
  if (path === '') return cur;
  for (const seg of path.slice(1).split('.')) {
    if (
      cur === null ||
      typeof cur !== 'object' ||
      !Object.prototype.hasOwnProperty.call(cur, seg)
    ) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function resolveInputPath(input: unknown, path: string): unknown {
  const value = walkPath(input, path);
  if (value === undefined) {
    throw new Error(
      `unknown input path "input${path}": the run input has no such field`,
    );
  }
  return value;
}

function resolveStepPath(ctx: InterpolateContext, stepId: string, path: string): unknown {
  const outputs = ctx.outputs ?? new Map<string, unknown>();
  if (!outputs.has(stepId)) {
    if (ctx.skippedSteps?.has(stepId)) {
      throw new Error(
        `step "${stepId}" was skipped, so "steps.${stepId}${path}" has no output to read`,
      );
    }
    throw new Error(
      `unknown step output "steps.${stepId}${path}": step "${stepId}" has not succeeded`,
    );
  }
  const value = walkPath(outputs.get(stepId), path);
  if (value === undefined) {
    throw new Error(
      `unknown step output path "steps.${stepId}${path}": step "${stepId}" output has no such field`,
    );
  }
  return value;
}

/**
 * Every step id a config value references as {{ steps.<id>... }}, in
 * first-seen order. Definition validation uses this to reject a
 * reference to a step that cannot have run before the consumer (unknown,
 * itself, a later step, another parallel branch), the same visibility
 * rule conditions already follow. Malformed placeholders are not
 * references and ship literal, as with input and secrets.
 */
export function stepOutputRefs(value: unknown): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const match of v.matchAll(REF_RE)) {
        const stepId = match[2];
        if (stepId !== undefined && !seen.has(stepId)) {
          seen.add(stepId);
          refs.push(stepId);
        }
      }
    } else if (Array.isArray(v)) {
      for (const x of v) visit(x);
    } else if (v !== null && typeof v === 'object') {
      for (const x of Object.values(v)) visit(x);
    }
  };
  visit(value);
  return refs;
}

/**
 * Deep-walk a step config (or any JSON value) and replace every
 * {{ secrets.NAME }}, {{ input.path }}, and {{ steps.id.path }}
 * reference in its strings. Object keys are not interpolated, only
 * values. Throws naming the missing secret, input path, or step output;
 * a secret value is never in the error.
 */
export function interpolateConfig(value: unknown, ctx: InterpolateContext): unknown {
  if (typeof value === 'string') {
    return value.replace(
      REF_RE,
      (
        _match,
        secretName: string | undefined,
        stepId: string | undefined,
        stepPath: string | undefined,
        inputPath: string | undefined,
      ) => {
        if (secretName !== undefined) {
          const secret = ctx.secrets.get(secretName);
          if (secret === undefined) {
            throw new Error(
              `unknown secret "${secretName}": no secret with that name is stored for this workflow`,
            );
          }
          return secret;
        }
        if (stepId !== undefined) {
          return renderValue(resolveStepPath(ctx, stepId, stepPath ?? ''));
        }
        return renderValue(resolveInputPath(ctx.input, inputPath ?? ''));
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
