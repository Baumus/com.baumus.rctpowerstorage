"""Compare ESLint finding counts by file, rule, severity, message and source."""
import json
import sys
from collections import Counter
from pathlib import Path


def findings(report, root):
    rows = json.loads(Path(report).read_text())
    if not rows:
        raise ValueError("Empty ESLint report")
    counts = Counter()
    for row in rows:
        path = Path(row["filePath"]).relative_to(Path(root).absolute())
        lines = row.get("source", "").splitlines()
        for item in row["messages"]:
            if item.get("fatal"):
                raise ValueError(f"ESLint failed to parse {path}")
            index = item.get("line", 0) - 1
            source = lines[index].strip() if 0 <= index < len(lines) else ""
            counts[path, item["ruleId"], item["severity"], item["message"], source] += 1
    return counts


if __name__ == "__main__":
    before = findings(sys.argv[1], "baseline")
    after = findings(sys.argv[2], "candidate")
    added = after - before
    for (path, rule, severity, _, _), count in added.most_common(20):
        print(f"{path}: {rule} (severity {severity}): +{count}")
    print(f"New lint findings: {sum(added.values())}")
    sys.exit(bool(added))
