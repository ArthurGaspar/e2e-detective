/**
 * Held-out evaluation: score the frozen classifier, the rules and an LLM on
 * fault families that never appeared in training (see HOLDOUT_SCENARIOS).
 * The truth is used here only to score answers that were produced without it.
 */
import { spawnSync } from "node:child_process";
import { extractFeatures } from "./features";
import { predict, rulesVerdict, topCause, type Model } from "./model";
import { CAUSES, type Cause } from "./scenarios";
import { inputFromCase, type CaseDoc } from "./store";

/** Git tag that froze the feature set and the committed model. */
export const FROZEN_TAG = "features-v1";
export const FROZEN_PATHS = ["agent/src/features.ts", "model/model.json"];

export interface HoldoutRow {
  id: string;
  test: string;
  scenario: string;
  cause: Cause;
  model: Cause;
  rules: Cause;
  /** The LLM's verdict, or null when it produced no valid report. */
  llm: Cause | null;
}

type Tally = Record<Cause, number>;

export interface HoldoutResult {
  generatedAt: string;
  frozen: { tag: string; unchanged: boolean | null };
  trainedOn: number;
  majorityClass: Cause;
  llm: string | null;
  samples: number;
  /** Cases the LLM was scored on without a valid report; they count as wrong. */
  noReport: number;
  accuracy: { model: number; rules: number; majority: number; llm: number | null };
  byScenario: Record<string, { cause: Cause; samples: number; correct: { model: number; rules: number; llm: number }; predicted: { model: Tally; llm: Tally } }>;
  cases: HoldoutRow[];
}

/** Classifies a case again with the frozen model, so the score doesn't depend on how the patrol was run. */
export function holdoutRow(model: Model, c: CaseDoc, llm: string | null): HoldoutRow {
  if (!c.truth.cause) throw new Error(`Case ${c._id} has no injected cause.`);
  const features = extractFeatures(inputFromCase(c));
  return {
    id: c._id,
    test: c.test.key,
    scenario: c.truth.scenario,
    cause: c.truth.cause,
    model: topCause(predict(model, features)),
    rules: rulesVerdict(features),
    llm: llm && c.report?.model === llm ? c.report.verdict : null,
  };
}

const tally = (): Tally => Object.fromEntries(CAUSES.map((c) => [c, 0])) as Tally;

export function scoreHoldout(rows: HoldoutRow[], opts: { majorityClass: Cause; llm: string | null; trainedOn: number; unchanged: boolean | null }): HoldoutResult {
  const n = Math.max(1, rows.length);
  const count = (pick: (r: HoldoutRow) => Cause | null) => rows.filter((r) => pick(r) === r.cause).length;
  const byScenario: HoldoutResult["byScenario"] = {};
  for (const r of rows) {
    const s = (byScenario[r.scenario] ??= { cause: r.cause, samples: 0, correct: { model: 0, rules: 0, llm: 0 }, predicted: { model: tally(), llm: tally() } });
    s.samples++;
    s.predicted.model[r.model]++;
    if (r.llm) s.predicted.llm[r.llm]++;
    if (r.model === r.cause) s.correct.model++;
    if (r.rules === r.cause) s.correct.rules++;
    if (r.llm === r.cause) s.correct.llm++;
  }
  return {
    generatedAt: new Date().toISOString(),
    frozen: { tag: FROZEN_TAG, unchanged: opts.unchanged },
    trainedOn: opts.trainedOn,
    majorityClass: opts.majorityClass,
    llm: opts.llm,
    samples: rows.length,
    noReport: opts.llm ? rows.filter((r) => !r.llm).length : 0,
    accuracy: {
      model: count((r) => r.model) / n,
      rules: count((r) => r.rules) / n,
      majority: rows.filter((r) => r.cause === opts.majorityClass).length / n,
      llm: opts.llm ? count((r) => r.llm) / n : null,
    },
    byScenario,
    cases: rows,
  };
}

/** True when the frozen files match the tag, false when they changed, null when git or the tag is unavailable. */
export function frozenUnchanged(cwd: string): boolean | null {
  const res = spawnSync("git", ["diff", "--quiet", FROZEN_TAG, "--", ...FROZEN_PATHS], { cwd });
  return res.status === 0 ? true : res.status === 1 ? false : null;
}
