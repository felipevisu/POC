// Deterministic grader: walks the expected answer and classifies every mismatch. No LLM judge.
export const ERROR_TYPES = [
  "format", //            reply isn't parseable JSON
  "fabricated_entity", // a name (store, salesman, product, category) that doesn't exist in the backend
  "wrong_selection", //   a real entity, but the wrong one (or wrong rank)
  "arithmetic_error", //  wrong number that appears in no tool output: computed wrong or invented
  "misattribution", //    wrong number copied from some tool output: right data, wrong place
  "incomplete", //        expected key/item missing from the reply
] as const;
export type ErrorType = (typeof ERROR_TYPES)[number];
export type Grade = { pass: boolean; errors: Record<ErrorType, number> };

export function parseReply(text: string): unknown {
  const s = text.replace(/```(json)?/g, "").trim();
  try {
    return JSON.parse(s);
  } catch {
    // Tolerate prose around the JSON; format is not what this POC measures.
    const start = s.search(/[{[]/), end = Math.max(s.lastIndexOf("}"), s.lastIndexOf("]"));
    return start >= 0 && end > start ? JSON.parse(s.slice(start, end + 1)) : JSON.parse(s);
  }
}

/** Every number found anywhere in a value (used to collect what tools actually returned). */
export function collectNumbers(value: unknown, out = new Set<number>()): Set<number> {
  if (typeof value === "number") out.add(value);
  else if (value && typeof value === "object") for (const v of Object.values(value)) collectNumbers(v, out);
  return out;
}

export function grade(text: string, expected: unknown, knownNames: Set<string>, toolNumbers: Set<number>): Grade {
  const errors = Object.fromEntries(ERROR_TYPES.map((t) => [t, 0])) as Record<ErrorType, number>;
  let got: unknown;
  try {
    got = parseReply(text);
  } catch {
    errors.format = 1;
    return { pass: false, errors };
  }

  const walk = (exp: unknown, act: unknown) => {
    if (act === undefined || act === null) return void errors.incomplete++;
    if (typeof exp === "number") {
      if (typeof act !== "number" || Math.abs(act - exp) > 0.01) errors[toolNumbers.has(act as number) ? "misattribution" : "arithmetic_error"]++;
    } else if (typeof exp === "string") {
      if (act !== exp) errors[typeof act === "string" && knownNames.has(act) ? "wrong_selection" : "fabricated_entity"]++;
    } else if (Array.isArray(exp)) {
      if (!Array.isArray(act)) return void errors.incomplete++;
      exp.forEach((e, i) => walk(e, act[i]));
    } else if (exp && typeof exp === "object") {
      if (typeof act !== "object" || Array.isArray(act)) return void errors.incomplete++;
      for (const [k, v] of Object.entries(exp)) walk(v, (act as Record<string, unknown>)[k]);
      // Extra keys: a real name in the wrong place is a wrong selection, an unknown one is made up.
      for (const k of Object.keys(act)) if (!(k in exp)) errors[knownNames.has(k) ? "wrong_selection" : "fabricated_entity"]++;
    }
  };
  walk(expected, got);
  return { pass: Object.values(errors).every((n) => n === 0), errors };
}

// Self-check: `node grade.ts`
if (import.meta.main) {
  const assert: typeof import("node:assert").strict = (await import("node:assert")).strict;
  const known = new Set(["Downtown", "Airport", "Ana", "Bruno", "Laptop", "Phone"]);
  const exp = { Downtown: { salesman: "Ana", growth: 100, topProducts: [{ product: "Laptop", revenue: 60 }] } };
  const g = (reply: unknown, nums: number[] = []) => grade(typeof reply === "string" ? reply : JSON.stringify(reply), exp, known, new Set(nums)).errors;
  const only = (t: ErrorType, n = 1) => ({ ...Object.fromEntries(ERROR_TYPES.map((x) => [x, 0])), [t]: n });

  assert.ok(grade(JSON.stringify(exp), exp, known, new Set()).pass);
  assert.ok(grade("Here you go:\n```json\n" + JSON.stringify(exp) + "\n```", exp, known, new Set()).pass);
  assert.deepEqual(g("not json"), only("format"));
  assert.deepEqual(g({ Downtown: { ...exp.Downtown, salesman: "Bruno" } }), only("wrong_selection"));
  assert.deepEqual(g({ Downtown: { ...exp.Downtown, salesman: "Zé Ninguém" } }), only("fabricated_entity"));
  assert.deepEqual(g({ Downtown: { ...exp.Downtown, growth: 101 } }), only("arithmetic_error"));
  assert.deepEqual(g({ Downtown: { ...exp.Downtown, growth: 42 } }, [42]), only("misattribution"));
  assert.deepEqual(g({ Downtown: { salesman: "Ana", growth: 100, topProducts: [] } }), only("incomplete"));
  assert.deepEqual(g({}), only("incomplete"));
  assert.deepEqual(g({ ...exp, Atlantis: {} }), only("fabricated_entity"));
  assert.deepEqual(g({ ...exp, Airport: {} }), only("wrong_selection"));
  assert.deepEqual(collectNumbers([{ a: 1, b: { c: [2, "x"] } }]), new Set([1, 2]));
  console.log("ok");
}
