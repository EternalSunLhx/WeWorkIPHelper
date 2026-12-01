from pathlib import Path
import shutil, zipfile, hashlib, json, sys
project = Path(__file__).resolve().parents[1]
destination = Path(sys.argv[1]).resolve() if len(sys.argv)>1 else project / "artifacts" / "delivery"
destination.mkdir(parents=True, exist_ok=True)
allowed_files = ["package.json","package-lock.json","tsconfig.json","next-env.d.ts","next.config.ts",".dockerignore",".gitignore",".gitattributes","Dockerfile","compose.yaml","README.md","THIRD_PARTY_NOTICES.md"]
allowed_directories = ["src","public","tests","scripts","docs","browser-worker",".github"]
excluded_parts = {"node_modules","artifacts","data",".git",".cache","__pycache__","test-results","browser-control"}
archive = destination / "weworkiphelper-next-1.0.0-source.zip"
with zipfile.ZipFile(archive,"w",compression=zipfile.ZIP_DEFLATED) as z:
    for name in allowed_files:
        p = project / name
        z.write(p, "WeWorkIPHelper-NextJS/" + name)
    for name in allowed_directories:
        for p in sorted((project / name).rglob("*")):
            if p.is_file() and not p.is_symlink() and not excluded_parts.intersection(p.relative_to(project).parts) and not p.name.startswith(".env"):
                z.write(p, "WeWorkIPHelper-NextJS/" + p.relative_to(project).as_posix())
image = project / "artifacts" / "weworkiphelper-next-1.0.0-linux-amd64.tar"
shutil.copyfile(image,destination/image.name)
shutil.copyfile(project/"compose.yaml",destination/"compose.yaml")
shutil.copyfile(project/"README.md",destination/"README.md")
shutil.copyfile(project/"docs"/"SECURITY.md",destination/"SECURITY.md")
(destination/"docs").mkdir(exist_ok=True)
shutil.copyfile(project/"docs"/"SECURITY.md",destination/"docs"/"SECURITY.md")
for filename in ["seccomp_profile.json","seccomp_profile.upstream.json","README.md","THIRD_PARTY_NOTICES.md","THIRD-PARTY-LICENSE.txt"]:
    metadata=project/"browser-worker"/filename
    if metadata.exists():
        (destination/"browser-worker").mkdir(exist_ok=True)
        shutil.copyfile(metadata,destination/"browser-worker"/filename)
sums=[]
for p in [destination/image.name, archive]:
    digest=hashlib.file_digest(p.open("rb"),"sha256").hexdigest()
    sums.append(f"{digest}  {p.name}")
(destination/"SHA256SUMS").write_text("\n".join(sums)+"\n",encoding="utf-8")
with zipfile.ZipFile(archive) as z:
    names=z.namelist()
    assert not any("/data/" in n or "/artifacts/" in n or "/node_modules/" in n or "/browser-control/" in n or n.endswith("control.key") or "preview-access" in n for n in names)
    assert "WeWorkIPHelper-NextJS/package-lock.json" in names
print(json.dumps({"source_files":len(names),"source_zip_bytes":archive.stat().st_size,"image_bytes":image.stat().st_size,"output":str(destination)},ensure_ascii=False))
