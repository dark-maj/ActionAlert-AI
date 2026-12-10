"""Build the Chrome Web Store zip: python scripts/package_extension.py

Leaves out the localhost permissions, which are only for development.
"""

import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "extension"
ALLOWED = {".js", ".html", ".css", ".png"}


def build(out_dir: Path = ROOT / "dist") -> Path:
    manifest = json.loads((SOURCE / "manifest.json").read_text(encoding="utf-8"))
    manifest["host_permissions"] = [h for h in manifest["host_permissions"] if h.startswith("https://")]
    out_dir.mkdir(exist_ok=True)
    out = out_dir / f"actionalert-ai-{manifest['version']}.zip"
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("manifest.json", json.dumps(manifest, indent=2))
        for path in sorted(SOURCE.rglob("*")):
            if path.is_file() and path.suffix in ALLOWED:
                z.write(path, path.relative_to(SOURCE).as_posix())
    return out


if __name__ == "__main__":
    print(build())
