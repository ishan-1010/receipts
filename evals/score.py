"""Grounding check of every message the eval run sent, with Future AGI's Faithfulness metric."""
import json
import sys
from pathlib import Path

from fi.evals.metrics.hallucination.metrics import Faithfulness
from fi.evals.metrics.hallucination.nli import _get_nli_pipeline

# The library silently switches to word overlap if the model cannot load. That is not a grounding check.
if not _get_nli_pipeline():
    sys.exit("NLI model did not load; refusing to score with the word-overlap fallback.")

messages = json.loads(Path(__file__).with_name("results.json").read_text())["messages"]
if not messages:
    sys.exit("No messages in results.json.")
batch = Faithfulness().evaluate([{"response": m["body"], "context": m["facts"]} for m in messages])
scores = [r.output for r in batch.eval_results]
for message, score in zip(messages, scores):
    if score < 1.0:
        print(f"{score:.2f}  {message['body']}")
print(f"faithfulness: mean {sum(scores) / len(scores):.3f} over {len(scores)} messages")
