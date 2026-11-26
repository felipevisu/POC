import { generateText, isStepCount } from "ai";
import { makeTools } from "./tools.ts";

// baseUrl: where the backend lives; fetch: optional, lets the caller observe backend traffic.
export type RunArgs = { baseUrl: string; fetch?: typeof globalThis.fetch; prompt: string; model: string };

// Traditional: one tool call per round-trip; every result flows through the model's context.
export function runTraditional({ baseUrl, fetch, prompt, model }: RunArgs) {
  // shortcut: hard cap so a runaway loop can't burn credits; finishReason "stop-condition" in results means raise it
  return generateText({ model, prompt, tools: makeTools(baseUrl, fetch), stopWhen: isStepCount(150) });
}
