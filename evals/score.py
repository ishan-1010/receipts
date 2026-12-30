"""Grounding check of outgoing messages against ledger records, with Future AGI's Faithfulness metric."""
import json
import sys
from collections import defaultdict
from pathlib import Path

from fi.evals.metrics.hallucination import nli
from fi.evals.metrics.hallucination.metrics import Faithfulness

# The library silently switches to word overlap if the model cannot load or a call fails.
if not nli._get_nli_pipeline():
    sys.exit("NLI model did not load; refusing to score with the word-overlap fallback.")


def _no_fallback(*_):
    raise SystemExit("The library tried the word-overlap fallback; scores would not be NLI scores.")


nli.check_entailment_heuristic = _no_fallback

results = Path(__file__).with_name("results")
messages = json.loads((results / "messages.json").read_text())
batch = Faithfulness().evaluate([{"response": m["body"], "context": m["facts"]} for m in messages])

by_template = defaultdict(list)
for message, result in zip(messages, batch.eval_results):
    message["score"], message["reason"] = result.output, result.reason
    by_template[message["template"]].append(result.output)
    print(f"{result.output:.2f}  {message['template']:<18} {message['body']}")

scores = [m["score"] for m in messages]
summary = {
    "model": nli._NLI_MODEL,
    "mean": round(sum(scores) / len(scores), 3),
    "below_1": sum(s < 1 for s in scores),
    "by_template": {t: round(sum(v) / len(v), 3) for t, v in by_template.items()},
}
(results / "grounding.json").write_text(json.dumps({**summary, "messages": messages}, indent=2, ensure_ascii=False))
print(json.dumps(summary, indent=2))
