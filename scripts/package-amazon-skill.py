"""Build a self-contained skill archive using only reviewed project files."""
from io import BytesIO
from pathlib import Path
from sys import argv
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent.parent
NAME = "amazon-us-competition"
SKILL = ROOT / "workbuddy" / "connector" / "skills" / NAME
FILES = {file: SKILL / file for file in (
    "SKILL.md", "agents/openai.yaml", "references/assessment.md", "references/market-evidence.md", "scripts/evaluate.mjs",
)}
for module in ("amazon-economics", "amazon-logistics", "amazon-postal-rates", "amazon-postage", "amazon-delivery", "amazon-buyer-value", "amazon-storage", "amazon-placement", "amazon-procurement", "amazon-advertising", "amazon-launch", "amazon-aftersales", "amazon-observations",
               "delimited-text", "amazon-offer-table", "amazon-assessment", "amazon-markdown", "amazon-query-report", "amazon-report-reader", "amazon-top-terms", "amazon-pricing-report", "amazon-demand", "amazon-catalog", "amazon-price-history", "amazon-portfolio"):
    FILES[f"scripts/lib/{module}.mjs"] = ROOT / "shared" / f"{module}.mjs"


def build():
    output = BytesIO()
    with ZipFile(output, "w") as archive:
        for name, file in sorted(FILES.items()):
            if file.is_symlink() or ROOT not in file.resolve(strict=True).parents:
                raise ValueError(f"无法打包项目外文件 {name}")
            entry = ZipInfo(f"{NAME}/{name}")
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, file.read_text(encoding="utf-8"), compress_type=ZIP_DEFLATED)
    with ZipFile(output) as archive:
        if archive.testzip() or len(archive.namelist()) != len(FILES):
            raise ValueError("压缩包自检失败。")
    return output.getvalue()


if __name__ == "__main__":
    if len(argv) != 2 or Path(argv[1]).suffix.lower() != ".zip":
        raise SystemExit("用法为 python scripts/package-amazon-skill.py 输出.zip")
    payload = build()
    with Path(argv[1]).open("xb") as destination:
        destination.write(payload)
    print(f"已打包 {len(FILES)} 份技能文件。")
