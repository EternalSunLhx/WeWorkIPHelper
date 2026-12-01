#!/usr/bin/env python3
"""Export already-tested amd64 images and a separate, secret-free deployment ZIP."""
from __future__ import annotations

import argparse
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import zipfile

PROJECT = Path(__file__).resolve().parents[1]
IMAGE_INPUTS = ("weworkiphelper-next:1.0.0", "weworkiphelper-browser:1.0.0")
REQUIRED_FILES = (
    "README.md", "THIRD_PARTY_NOTICES.md", "docs/SECURITY.md",
    "browser-worker/README.md", "browser-worker/seccomp_profile.json",
    "browser-worker/seccomp_profile.upstream.json", "browser-worker/THIRD_PARTY_NOTICES.md",
    "browser-worker/THIRD-PARTY-LICENSE.txt",
)


def run(arguments: list[str]) -> str:
    result = subprocess.run(arguments, cwd=PROJECT, check=True, capture_output=True, text=True)
    return result.stdout.strip()


def file_bytes(relative: str) -> bytes:
    candidate = PROJECT / relative
    if candidate.is_symlink() or not candidate.is_file():
        raise ValueError(f"Missing regular distribution file: {relative}")
    if not candidate.resolve().is_relative_to(PROJECT.resolve()):
        raise ValueError("Distribution file escapes the source directory")
    if candidate.stat().st_size > 4 * 1024 * 1024:
        raise ValueError(f"Unexpectedly large distribution document: {relative}")
    return candidate.read_bytes()


def release_compose(version: str) -> bytes:
    source = file_bytes("compose.yaml").decode("utf-8-sig")
    replacements = {
        "weworkiphelper-next:1.0.0": f"weworkiphelper:{version}",
        "weworkiphelper-browser:1.0.0": f"weworkiphelper-browser:{version}",
        "office-weworkiphelper-next": "office-weworkiphelper",
        "/weworkiphelper-next/": "/weworkiphelper/",
    }
    for original, replacement in replacements.items():
        if original not in source:
            raise ValueError(f"Source Compose contract changed: {original}")
        source = source.replace(original, replacement)
    if re.search(r"^\s*build\s*:", source, flags=re.MULTILINE):
        raise ValueError("Release Compose must use the imported images, not a local build")
    if len(re.findall(r"^\s*image\s*:", source, flags=re.MULTILINE)) != 2:
        raise ValueError("Expected exactly two release images")
    for image in (f"weworkiphelper:{version}", f"weworkiphelper-browser:{version}"):
        if not re.search(r"^\s*image:\s*" + re.escape(image) + r"\s*$", source, flags=re.MULTILINE):
            raise ValueError("Release Compose image tags do not match the export")
    if not re.search(r'^\s*CHROMIUM_SANDBOX:\s*"false"\s*$', source, flags=re.MULTILINE):
        raise ValueError("Release Compose must explicitly select Chromium compatibility mode")
    if re.search(r"^\s*-\s*seccomp\s*[=:]", source, flags=re.MULTILINE):
        raise ValueError("Synology compatibility Compose must not require a Docker seccomp profile")
    return source.encode("utf-8")


def digest(path: Path) -> str:
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


def build_release(version: str, destination: Path, source_sha: str) -> dict[str, str]:
    if not re.fullmatch(r"\d{8}-\d{4}", version):
        raise ValueError("Version must be YYYYMMDD-HHmm in Asia/Shanghai")
    datetime.strptime(version, "%Y%m%d-%H%M")
    if not re.fullmatch(r"[a-f0-9]{40}", source_sha):
        raise ValueError("A complete source commit SHA is required")
    destination = destination.resolve()
    if not destination.is_relative_to((PROJECT / "artifacts").resolve()):
        raise ValueError("Release output must remain below this project's artifacts directory")
    names = {
        "version": version,
        "image_archive": f"weworkiphelper-{version}-linux-amd64.tar",
        "config_archive": f"weworkiphelper-{version}-synology-amd64.zip",
    }
    documents = {name: file_bytes(name) for name in REQUIRED_FILES}
    # Do not invent a license choice for the independent application. If the
    # repository owner later adds one, include it alongside dependency notices.
    for name in ("LICENSE", "LICENSE.md", "LICENSE.txt"):
        if (PROJECT / name).exists():
            documents[name] = file_bytes(name)
    # Additional checked-in Markdown deployment/provenance pages are safe to ship;
    # runtime directories, databases, .env files and node_modules are never walked.
    for document in sorted((PROJECT / "docs").glob("*.md")):
        relative = document.relative_to(PROJECT).as_posix()
        documents[relative] = file_bytes(relative)
    compose = release_compose(version)
    destination.mkdir(parents=True, exist_ok=True)
    for filename in (names["image_archive"], names["config_archive"], "SHA256SUMS", "release-manifest.json", "release-notes.md"):
        if (destination / filename).exists():
            raise ValueError("Refusing to overwrite an existing release output")
    for image in IMAGE_INPUTS:
        if run(["docker", "image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image]) != "linux/amd64":
            raise ValueError(f"Expected a tested Linux/amd64 image: {image}")
    outputs = (f"weworkiphelper:{version}", f"weworkiphelper-browser:{version}")
    for original, target in zip(IMAGE_INPUTS, outputs):
        run(["docker", "tag", original, target])
    image_archive = destination / names["image_archive"]
    run(["docker", "save", "--output", str(image_archive), *outputs])
    if not image_archive.is_file() or image_archive.stat().st_size == 0:
        raise ValueError("Docker did not produce an image archive")
    manifest = {
        "release": version, "version_timezone": "Asia/Shanghai", "platform": "linux/amd64",
        "source_commit": source_sha, "source_package_version": json.loads(file_bytes("package.json"))["version"],
        "images": list(outputs), "image_archive": names["image_archive"], "config_archive": names["config_archive"],
        "image_archive_sha256": digest(image_archive),
        "browser_chromium_sandbox": False, "browser_docker_custom_seccomp": False,
    }
    manifest_bytes = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    config_archive = destination / names["config_archive"]
    with zipfile.ZipFile(config_archive, "x", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("compose.yaml", compose)
        archive.writestr("release-manifest.json", manifest_bytes)
        for relative, content in sorted(documents.items()):
            archive.writestr(relative, content)
    (destination / "release-manifest.json").write_bytes(manifest_bytes)
    (destination / "SHA256SUMS").write_text(
        "".join(f"{digest(destination / names[key])}  {names[key]}\n" for key in ("image_archive", "config_archive")),
        encoding="utf-8", newline="\n",
    )
    notes = f"""群晖 Container Manager / Docker 离线部署包，目标平台 **Linux/amd64**。

发布标识：`{version}`（Asia/Shanghai，精确到分钟）。源码提交：`{source_sha}`。
镜像标签用于标识本次打包，应用内部的源码版本仍以 `package.json` 为准。

本次提供三个文件：

- `{names['image_archive']}`：同时包含主服务和浏览器服务镜像；默认 Compose 明确选择群晖兼容模式。
- `{names['config_archive']}`：日期标签一致的 Compose、README、可选沙箱配置资料和许可说明。
- `SHA256SUMS`：前两个文件的 SHA-256 校验值。

登录二维码更新：可在“任务与通知”单独启用登录失效时的群机器人 Webhook 二维码推送（默认关闭）。未扫码时约 4 分钟重新获取并推送，不延长企业微信原二维码有效期；手机确认和短信阶段保留原登录上下文，可在管理页继续。每轮最长等待 15 分钟，登录验证成功后停止；旧群消息不会自动替换，以最新二维码为准。

下载后先执行 `sha256sum -c SHA256SUMS`，再通过群晖导入镜像，或执行：

```sh
docker load -i {names['image_archive']}
```

解压配置 ZIP 到项目目录，按 README 修改 `APP_ORIGIN`、端口、UID/GID 和数据目录，再执行 `docker compose up -d`。
本版群晖配置通过 `CHROMIUM_SANDBOX: "false"` 关闭 Chromium 内部沙箱，并移除 Docker 自定义 seccomp 要求，解决不支持该内核功能时容器无法启动的问题。
非 root、只读文件系统、`no-new-privileges`、`cap_drop: ALL` 和浏览器服务不映射端口等配置继续保留；它们不能完全替代浏览器内部沙箱。
镜像内 `/app/security/` 同时保留可选策略与第三方许可，默认部署无需在宿主机提供 seccomp 文件。

已有部署：导入两张新镜像，替换 Compose 中对应日期标签，在浏览器服务 `environment` 加入上述设置，并删除 `security_opt` 下的 `seccomp=...` 那一行；保留原数据路径及密钥，再重新创建容器。

构建已运行现有单元测试、断网主镜像验证，以及兼容模式和沙箱模式的断网 Chromium 键盘与二维码回归。群晖实机和实际群机器人推送仍需部署后验证；不包含用户数据、Cookie、二维码或密钥。
"""
    (destination / "release-notes.md").write_text(notes, encoding="utf-8", newline="\n")
    return names


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True)
    parser.add_argument("--output-dir", type=Path, default=PROJECT / "artifacts" / "release")
    parser.add_argument("--source-sha", default=os.environ.get("GITHUB_SHA", ""))
    arguments = parser.parse_args()
    names = build_release(arguments.version, arguments.output_dir, arguments.source_sha)
    if os.environ.get("GITHUB_OUTPUT"):
        with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8", newline="\n") as stream:
            for key, value in names.items():
                stream.write(f"{key}={value}\n")
    print(json.dumps(names, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        detail = str(error) if isinstance(error, ValueError) else type(error).__name__
        print(f"Release packaging failed: {detail}", file=sys.stderr)
        raise SystemExit(1) from None
