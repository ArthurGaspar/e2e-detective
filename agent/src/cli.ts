/**
 * e2e-detective command line.
 *
 *   patrol       run all tests once with hidden faults and open cases for failures
 *   sweep        run many patrols to build a labeled training set
 *   train        retrain the classifier and report cross-validated accuracy
 *   evaluate [--by journey]  reproduce validation metrics without rewriting the model;
 *                with --by journey, leave each journey out in turn instead of k-fold
 *   holdout [--runs N] [--scenario id] [--agent --model qwen3 --limit N]  score the frozen model, the rules and
 *                optionally the LLM agent on fault families never seen in training
 *   investigate [--agent]  write LLM reports for cases that don't have one (needs Ollama)
 *   generate     record a Playwright test from a plain-language journey (needs Ollama)
 *   heal         rewrite a broken locator in a spec using a case's best lead
 *   analyze-trace <trace.zip> [--format json|markdown|sarif] [--output path]
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generate } from "./generate";
import { applyHeal } from "./heal";
import { interrogate } from "./investigate";
import { investigateAgent } from "./investigate-agent";
import { Ollama } from "./llm";
import { evaluate, evaluateByGroup, train, type Model, type Sample } from "./model";
import { MODEL_PATH, ROOT, loadModel, patrol } from "./patrol";
import { FEATURES, extractFeatures, type FeatureInput } from "./features";
import { frozenUnchanged, holdoutRow, scoreHoldout } from "./holdout";
import { CAUSES, HOLDOUT_SCENARIOS, isHoldout } from "./scenarios";
import { createStore, inputFromCase, type CaseDoc, type Store } from "./store";
import { analyzeTrace, formatTraceReport, type ReportFormat } from "./analyze-trace";

const TRAINING_PATH = join(ROOT, "model/training.jsonl");
const HOLDOUT_PATH = join(ROOT, "model/holdout.json");

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: "string", default: ".runs-data" },
    seed: { type: "string" },
    target: { type: "string" },
    trigger: { type: "string", default: "manual" },
    scenario: { type: "string" },
    runs: { type: "string" },
    limit: { type: "string" },
    retrain: { type: "boolean", default: false },
    "faults-only": { type: "boolean", default: false },
    model: { type: "string" },
    agent: { type: "boolean", default: false },
    format: { type: "string", default: "json" },
    output: { type: "string", short: "o" },
    by: { type: "string" },
  },
});

const [command, ...args] = positionals;
let activeStore: Store | undefined;
const store = async () => activeStore ??= await createStore(resolve(ROOT, values.data!));
const seed = () => (values.seed ? Number(values.seed) : Math.floor(Math.random() * 2 ** 31));

/** One line per labeled failure: its case id, test key, evidence and injected cause. Features are computed on read. */
interface TrainingRecord {
  id: string;
  /** testKey of the failing test; groups samples by journey for validation. */
  test?: string;
  cause: Sample["cause"];
  input: FeatureInput;
}

function readTraining(): TrainingRecord[] {
  if (!existsSync(TRAINING_PATH)) return [];
  return readFileSync(TRAINING_PATH, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as TrainingRecord)
    .filter((r) => r.input);
}

// Held-out fault families never become training samples.
const record = (c: CaseDoc): TrainingRecord | null =>
  c.truth.cause && !isHoldout(c.truth.scenario) ? { id: c._id, test: c.test.key, cause: c.truth.cause, input: inputFromCase(c) } : null;

/**
 * The bundled training set plus the store's labeled cases, one sample per case:
 * the same case can be in both (the training set was exported from patrol data).
 */
function samplesFrom(cases: CaseDoc[]): Sample[] {
  const byId = new Map(readTraining().map((r) => [r.id, r]));
  for (const c of cases) {
    const r = record(c);
    if (r) byId.set(r.id, r);
  }
  return [...byId.values()].map((r) => ({ cause: r.cause, features: extractFeatures(r.input), group: r.test }));
}

/**
 * Retrains on the bundled training set plus every labeled case in the store and
 * saves the result next to the cases, so the published model improves with each
 * patrol. Falls back to the bundled model while there is too little data.
 */
async function retrain(s: Store): Promise<Model | null> {
  const samples = samplesFrom(await s.listCases());
  if (samples.length < 20) return loadModel();
  const model: Model = { ...train(samples), metrics: evaluate(samples) };
  mkdirSync(resolve(ROOT, values.data!), { recursive: true });
  writeFileSync(join(resolve(ROOT, values.data!), "model.json"), JSON.stringify(model));
  return model;
}

async function main() {
  switch (command) {
    case "analyze-trace": {
      if (args.length !== 1) throw new Error("Usage: npm run analyze-trace -- <trace.zip> [--format json|markdown|sarif] [--output path]");
      if (!["json", "markdown", "sarif"].includes(values.format!)) throw new Error("Format must be json, markdown or sarif.");
      const input = resolve(args[0]);
      const output = values.output ? resolve(values.output) : null;
      if (output === input) throw new Error("Output must differ from the input trace ZIP.");
      const result = formatTraceReport(analyzeTrace(input), values.format as ReportFormat);
      if (output) {
        mkdirSync(resolve(output, ".."), { recursive: true });
        writeFileSync(output, result);
      } else process.stdout.write(result);
      break;
    }
    case "patrol": {
      const s = await store();
      const model = values.retrain ? await retrain(s) : loadModel();
      const { run, cases } = await patrol({ store: s, model, seed: seed(), trigger: values.trigger!, target: values.target, scenario: values.scenario });
      await s.rebuildIndex();
      console.log(`Run ${run._id}: ${run.tests.length} tests, ${cases.length} case(s) opened.`);
      for (const c of cases) console.log(`  ${c._id}  ${c.test.title}  -> ${c.verdict.cause} (${Math.round(c.verdict.confidence * 100)}%)  [injected: ${c.truth.scenario}]`);
      break;
    }
    case "sweep": {
      const runs = Number(values.runs ?? 10);
      const s = activeStore = await createStore(resolve(ROOT, ".sweep-data"));
      let added = 0;
      for (let i = 0; i < runs; i++) {
        const { cases } = await patrol({ store: s, model: null, seed: seed(), trigger: "sweep", target: values.target, faultsOnly: values["faults-only"] });
        for (const c of cases) {
          const r = record(c);
          if (r) {
            appendFileSync(TRAINING_PATH, JSON.stringify(r) + "\n");
            added++;
          }
        }
        console.log(`sweep ${i + 1}/${runs}: ${cases.length} case(s)`);
      }
      console.log(`Added ${added} labeled samples to ${TRAINING_PATH}.`);
      break;
    }
    case "train": {
      const samples = samplesFrom(await (await store()).listCases());
      if (samples.length < 20) throw new Error(`Only ${samples.length} labeled samples; run \`npm run sweep\` first.`);
      const metrics = evaluate(samples);
      const model = { ...train(samples), metrics };
      writeFileSync(MODEL_PATH, JSON.stringify(model, null, 1));
      const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
      console.log(`Trained on ${samples.length} samples. Cross-validated accuracy ${pct(metrics.accuracy)} (rules ${pct(metrics.rulesAccuracy)}, majority ${pct(metrics.majorityAccuracy)}).`);
      break;
    }
    case "evaluate": {
      const samples = samplesFrom(await (await store()).listCases());
      if (samples.length < 20) throw new Error(`Only ${samples.length} labeled samples; at least 20 are required.`);
      if (values.by && values.by !== "journey") throw new Error("--by accepts only journey.");
      const metrics = values.by ? evaluateByGroup(samples) : evaluate(samples, 5, values.seed ? Number(values.seed) : 1);
      console.log(JSON.stringify(metrics, null, 2));
      console.error("Exploratory case-level cross-validation on synthetic faults; repeated journeys and feature tuning limit generalization.");
      break;
    }
    case "holdout": {
      const model = loadModel();
      if (!model) throw new Error("No model/model.json to evaluate.");
      if (model.features.join() !== FEATURES.join()) throw new Error("model/model.json was trained on a different feature list than FEATURES.");
      const unchanged = frozenUnchanged(ROOT);
      if (unchanged !== true) console.warn(unchanged === false ? "Warning: features.ts or model.json differ from the features-v1 tag; the model is not the frozen one." : "Warning: couldn't compare with the features-v1 tag.");
      const s = activeStore = await createStore(resolve(ROOT, ".holdout-data"));
      const runs = Number(values.runs ?? 3);
      if (values.scenario && !isHoldout(values.scenario)) throw new Error(`${values.scenario} is not a held-out scenario.`);
      for (const scenario of HOLDOUT_SCENARIOS.filter((x) => !values.scenario || x.id === values.scenario)) {
        for (let i = 0; i < runs; i++) {
          const { cases } = await patrol({ store: s, model, seed: seed(), trigger: "holdout", target: values.target, scenario: scenario.id });
          console.log(`${scenario.id} ${i + 1}/${runs}: ${cases.length} case(s)`);
        }
      }
      const llmName = values.agent || values.model ? new Ollama(values.model).model : null;
      if (values.agent) {
        const llm = new Ollama(values.model);
        const open = (await s.listCases()).filter((c) => isHoldout(c.truth.scenario) && c.report?.model !== llm.model).sort((a, b) => a._id.localeCompare(b._id));
        const batch = values.limit ? open.slice(0, Number(values.limit)) : open;
        for (const [i, c] of batch.entries()) {
          process.stdout.write(`[${i + 1}/${batch.length}, ${open.length} without a report] ${llm.model} on ${c._id}… `);
          try {
            c.report = await investigateAgent(llm, c);
            await s.saveCase(c, null);
            console.log(c.report.verdict);
          } catch (err) {
            console.log(`no report: ${(err as Error).message.slice(0, 120)}`);
          }
        }
        await llm.unload();
      }
      await s.rebuildIndex();
      const cases = (await s.listCases()).filter((c) => isHoldout(c.truth.scenario)).sort((a, b) => a._id.localeCompare(b._id));
      if (!cases.length) throw new Error("No held-out cases yet; run with --runs 1 or more.");
      const support = model.metrics?.perClass;
      const majorityClass = support ? CAUSES.reduce((a, b) => (support[b].support > support[a].support ? b : a)) : "outdated_test";
      const result = scoreHoldout(cases.map((c) => holdoutRow(model, c, llmName)), { majorityClass, llm: llmName, trainedOn: model.trainedOn, unchanged });
      writeFileSync(HOLDOUT_PATH, JSON.stringify(result, null, 1) + "\n");
      const pct = (x: number | null) => (x === null ? "-" : `${(x * 100).toFixed(1)}%`);
      console.log(`\n${result.samples} held-out cases. Frozen model ${pct(result.accuracy.model)}, rules ${pct(result.accuracy.rules)}, majority ${pct(result.accuracy.majority)}, LLM ${pct(result.accuracy.llm)}${result.noReport ? ` (${result.noReport} without a valid report, counted wrong)` : ""}.`);
      for (const [id, x] of Object.entries(result.byScenario)) {
        console.log(`  ${id} (${x.cause}, n=${x.samples}): model ${x.correct.model}, rules ${x.correct.rules}${llmName ? `, LLM ${x.correct.llm}` : ""}`);
      }
      console.log(`Wrote ${HOLDOUT_PATH}.`);
      break;
    }
    case "investigate": {
      const s = await store();
      const llm = new Ollama(values.model);
      const open = (await s.listCases()).filter((c) => !c.report).sort((a, b) => b._id.localeCompare(a._id)).slice(0, Number(values.limit ?? 20));
      if (!open.length) console.log("Every case already has a report.");
      for (const c of open) {
        process.stdout.write(`Interrogating ${c._id} (${c.test.title})… `);
        try {
          c.report = await (values.agent ? investigateAgent(llm, c) : interrogate(llm, c));
          await s.saveCase(c, null);
          const truth = c.truth.cause ?? "unknown";
          console.log(`${c.report.verdict} (${Math.round(c.report.confidence * 100)}%), injected cause: ${truth}`);
        } catch (err) {
          console.log(`failed: ${(err as Error).message}`);
          if (values.agent) process.exitCode = 1;
        }
      }
      await llm.unload();
      await s.rebuildIndex();
      break;
    }
    case "generate": {
      if (!args.length) throw new Error("Usage: npm run generate -- journeys/<name>.md [...]");
      const llm = new Ollama(values.model);
      for (const journey of args) {
        console.log(`Recording ${journey} with ${llm.model}`);
        const r = await generate(llm, resolve(ROOT, journey));
        console.log(r.ok ? `  -> ${r.file} (${r.steps} steps, ${r.rejected} rejected tries)` : `  -> failed: ${r.reason}`);
      }
      break;
    }
    case "heal": {
      const id = args[0];
      if (!id) throw new Error("Usage: npm run heal -- <caseId>");
      const c = await (await store()).getCase(id);
      if (!c) throw new Error(`No case ${id} in ${values.data}`);
      const broken = c.attempts[c.attempts.length - 1].locator;
      const replacement = c.report?.fixedLocator ?? c.healLeads[0]?.locator;
      if (!broken || !replacement) throw new Error("This case has no broken locator or no replacement to suggest.");
      const specPath = join(ROOT, "tests", c.test.file);
      const src = readFileSync(specPath, "utf8");
      const healed = applyHeal(src, broken, replacement);
      if (!healed) throw new Error(`Couldn't find ${broken} in ${c.test.file}; edit it by hand.`);
      writeFileSync(specPath, healed);
      console.log(`Replaced ${broken}\n    with ${replacement}\nin tests/${c.test.file}. Review the diff, then run the test.`);
      break;
    }
    default:
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].replace(/^\/\*\*?/, "").replace(/^ \* ?/gm, ""));
  }
}

main().finally(async () => {
  await activeStore?.close();
}).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
