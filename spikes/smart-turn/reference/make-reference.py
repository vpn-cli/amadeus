"""Make reference/features-reference.json with the numpy reference code of Smart Turn.

The script gets 2 pinned files of the reference code, checks the SHA-256 of each and
stores them in spikes/smart-turn/out/reference/ (not in git). Then it computes the
features of 3 cases with that code and writes reference/features-reference.json.
The TypeScript port (features.ts) is tested against that file.

Run it from the repo root: pnpm -C spikes/smart-turn reference
It needs only the Python standard library and numpy.
"""

import hashlib
import importlib.util
import json
import sys
import urllib.request
import wave
from pathlib import Path

import numpy as np

# The downloaded reference code stays as it is: no bytecode cache next to it.
sys.dont_write_bytecode = True

FEATURES_URL = "https://raw.githubusercontent.com/pipecat-ai/pipecat/a27f2ce499466d01602f8a41ee50e0db3270e1fc/src/pipecat/audio/turn/smart_turn/_whisper_features.py"
FEATURES_SHA256 = "139b047d10dee42ad5b4894489012e515a882d8f5e2bffe8ad27b30728fc9968"
FIT_URL = "https://raw.githubusercontent.com/pipecat-ai/smart-turn/4e12f2bbef04e47c348836f57100885f6973a5ae/audio_utils.py"
FIT_SHA256 = "22fed11a57d019350d6e4821895ce749220ed06203220e8c44a7c32ab31f2595"

NUMPY_VERSION = "2.5.5"
FRAME_STEP = 32
MEL_BINS = 80
FRAMES = 800

# id, repo-relative WAV path (None: zero samples), startSample, endSample
CASES = [
    ("mid-pause-pause", "fixtures/audio/mid-pause.wav", 111056, 137376),
    ("speech-normal-10s", "fixtures/audio/speech-normal.wav", 0, 160000),
    ("silence-1s", None, 0, 16000),
]

REFERENCE_DIR = Path(__file__).resolve().parent
SPIKE_DIR = REFERENCE_DIR.parent
REPO_ROOT = SPIKE_DIR.parent.parent
OUT_DIR = SPIKE_DIR / "out" / "reference"
OUTPUT_FILE = REFERENCE_DIR / "features-reference.json"


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def get_pinned_file(url: str, sha256: str, name: str) -> Path:
    """Return the stored file. Get it only if the stored file is missing or has a different SHA-256."""
    path = OUT_DIR / name
    if path.is_file() and sha256_of(path) == sha256:
        return path
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(url, timeout=60) as response:
        body = response.read()
    actual = hashlib.sha256(body).hexdigest()
    if actual != sha256:
        sys.exit(f"SHA-256 mismatch for {url}: expected {sha256}, got {actual}")
    path.write_bytes(body)
    return path


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        sys.exit(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read_samples(wav: str | None, start: int, end: int) -> np.ndarray:
    """The int16 samples [start, end) as float32 values divided by 32768.0."""
    if wav is None:
        samples = np.zeros(end - start, dtype=np.int16)
    else:
        with wave.open(str(REPO_ROOT / wav), "rb") as reader:
            if reader.getnchannels() != 1 or reader.getsampwidth() != 2 or reader.getframerate() != 16000:
                sys.exit(f"{wav} is not 16 kHz mono pcm16")
            data = reader.readframes(reader.getnframes())
        samples = np.frombuffer(data, dtype="<i2")[start:end]
        if samples.size != end - start:
            sys.exit(f"{wav} has fewer than {end} samples")
    return samples.astype(np.float32) / np.float32(32768.0)


def rounded(value: float) -> float:
    return round(float(value), 6)


def main() -> None:
    if np.__version__ != NUMPY_VERSION:
        sys.exit(f"numpy {np.__version__} is not the pinned version {NUMPY_VERSION}")
    features_path = get_pinned_file(FEATURES_URL, FEATURES_SHA256, "_whisper_features.py")
    fit_path = get_pinned_file(FIT_URL, FIT_SHA256, "audio_utils.py")
    whisper_features = load_module("smart_turn_whisper_features", features_path)
    audio_utils = load_module("smart_turn_audio_utils", fit_path)

    cases = []
    for case_id, wav, start, end in CASES:
        audio = read_samples(wav, start, end)
        features = whisper_features.compute_whisper_log_mel_features(
            audio_utils.truncate_audio_to_last_n_seconds(audio, n_seconds=8), do_normalize=True
        )
        if features.shape != (MEL_BINS, FRAMES):
            sys.exit(f"{case_id}: unexpected shape {features.shape}")
        values = [rounded(features[mel, frame]) for mel in range(MEL_BINS) for frame in range(0, FRAMES, FRAME_STEP)]
        case = {
            "id": case_id,
            "wav": wav,
            "startSample": start,
            "endSample": end,
            "sum": rounded(np.sum(features.astype(np.float64))),
            "min": rounded(features.min()),
            "max": rounded(features.max()),
            "values": values,
        }
        cases.append(case)
        print(f"{case_id}: sum {case['sum']} min {case['min']} max {case['max']}")

    source = {
        "featuresUrl": FEATURES_URL,
        "featuresSha256": FEATURES_SHA256,
        "fitUrl": FIT_URL,
        "fitSha256": FIT_SHA256,
    }
    lines = [
        "{",
        '  "version": 1,',
        f'  "source": {json.dumps(source, indent=None, separators=(", ", ": "))},',
        f'  "numpy": {json.dumps(NUMPY_VERSION)},',
        f'  "frameStep": {FRAME_STEP},',
        '  "cases": [',
    ]
    for index, case in enumerate(cases):
        head = {key: case[key] for key in ("id", "wav", "startSample", "endSample", "sum", "min", "max")}
        head_text = json.dumps(head, separators=(", ", ": "))[1:-1]
        values_text = json.dumps(case["values"], separators=(",", ":"))
        comma = "," if index < len(cases) - 1 else ""
        lines.append(f'    {{{head_text},\n      "values": {values_text}}}{comma}')
    lines.append("  ]")
    lines.append("}")
    OUTPUT_FILE.write_bytes(("\n".join(lines) + "\n").encode("ascii"))
    print(f"Wrote {OUTPUT_FILE.relative_to(REPO_ROOT).as_posix()} with numpy {np.__version__}")


if __name__ == "__main__":
    main()
