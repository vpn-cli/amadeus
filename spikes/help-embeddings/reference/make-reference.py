"""Make reference/tokens-reference.json with the Hugging Face tokenizers library.

The script reads the 2 pinned tokenizer.json files below spikes/help-embeddings/out/ (run the
script `model` first) and checks the SHA-256 of each. It encodes each passage text and each query
text of the help search with the library, and writes the token ids to reference/tokens-reference.json.
The TypeScript tokenizer (tokenizer.ts) is compared with that file before each measurement.

Run it from the repo root: pnpm -C spikes/help-embeddings reference
It needs uv. uv gets the pinned tokenizers package from PyPI. The script itself makes no network call.
"""

import hashlib
import json
import sys
from pathlib import Path

import tokenizers
from tokenizers import Tokenizer

SPIKE_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = SPIKE_DIR.parent.parent
ARTICLES_FILE = REPO_ROOT / "apps" / "server" / "config" / "help" / "articles.json"
QUERIES_FILE = REPO_ROOT / "apps" / "server" / "config" / "help" / "queries.json"
OUTPUT_FILE = SPIKE_DIR / "reference" / "tokens-reference.json"

TOKENIZERS_VERSION = "1.0.1"

# The same values as models.ts.
TOKENIZER_FILES = {
    "minilm-l6-v2": "be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037",
    "bge-small-en-v1.5": "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
}
BGE_QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: "


def texts_for(model_id: str, articles: list, queries: list) -> list:
    """The (key, text) pairs of one tokenizer. The text rules are the rules of models.ts."""
    pairs = [(f"passage:{a['id']}", f"{a['title']}. {a['body']}") for a in articles]
    pairs += [(f"query:{q['id']}", q["query"]) for q in queries]
    if model_id == "bge-small-en-v1.5":
        pairs += [(f"instruction:{q['id']}", BGE_QUERY_INSTRUCTION + q["query"]) for q in queries]
    return pairs


def main() -> None:
    if tokenizers.__version__ != TOKENIZERS_VERSION:
        sys.exit(f"tokenizers {tokenizers.__version__} is not the pinned version {TOKENIZERS_VERSION}")
    articles = json.loads(ARTICLES_FILE.read_text(encoding="utf-8"))["articles"]
    queries = json.loads(QUERIES_FILE.read_text(encoding="utf-8"))["queries"]

    lines = [
        "{",
        '  "version": 1,',
        f'  "tokenizers": {json.dumps(TOKENIZERS_VERSION)},',
        '  "models": [',
    ]
    model_ids = list(TOKENIZER_FILES)
    for index, model_id in enumerate(model_ids):
        path = SPIKE_DIR / "out" / model_id / "tokenizer.json"
        if not path.is_file():
            sys.exit(f"{path} is absent. Run: pnpm -C spikes/help-embeddings model --model {model_id}")
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual != TOKENIZER_FILES[model_id]:
            sys.exit(f"SHA-256 mismatch for {path}: expected {TOKENIZER_FILES[model_id]}, got {actual}")
        # tokenizers 1.0 encodes with a compiled tokenizer. padding=None and truncation=None
        # give the ids of the whole text with [CLS] and [SEP], and no [PAD].
        tokenizer = Tokenizer.from_file(str(path)).compile()
        pairs = texts_for(model_id, articles, queries)
        longest = 0
        lines.append(f'    {{"id": {json.dumps(model_id)}, "tokenizerSha256": {json.dumps(actual)}, "ids": {{')
        for pair_index, (key, text) in enumerate(pairs):
            ids = tokenizer.encode(text, add_special_tokens=True, padding=None, truncation=None).ids
            longest = max(longest, len(ids))
            comma = "," if pair_index < len(pairs) - 1 else ""
            lines.append(f"      {json.dumps(key)}: {json.dumps(ids, separators=(',', ':'))}{comma}")
        comma = "," if index < len(model_ids) - 1 else ""
        lines.append(f"    }}}}{comma}")
        print(f"{model_id}: {len(pairs)} texts, longest {longest} tokens")
    lines.append("  ]")
    lines.append("}")
    OUTPUT_FILE.write_bytes(("\n".join(lines) + "\n").encode("ascii"))
    print(f"Wrote {OUTPUT_FILE.relative_to(REPO_ROOT).as_posix()} with tokenizers {tokenizers.__version__}")


if __name__ == "__main__":
    main()
