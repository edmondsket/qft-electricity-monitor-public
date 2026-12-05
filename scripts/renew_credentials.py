#!/usr/bin/env python3
"""Validate a fresh QFT capture, prepare Cloudflare updates, and optionally sync GitHub Secrets.

No credential values are printed. Run locally, not on a scheduled runner.
"""
import argparse
from datetime import datetime, timezone
from decimal import Decimal
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPSHandler, HTTPRedirectHandler

URL = "https://qft.quanfangtongvip.com/api/wechat/smart/device/detail?deviceType=2"
PRIVATE = Path(__file__).resolve().parents[1] / "qft-private"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def validate(headers):
    try:
        import certifi
        context = ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        context = ssl.create_default_context()
    opener = build_opener(NoRedirect(), HTTPSHandler(context=context))
    with opener.open(Request(URL, headers=headers), timeout=20) as response:
        result = json.loads(response.read(2 * 1024 * 1024))
    if result.get("code") != 200 or not isinstance(result.get("data"), list):
        raise RuntimeError("新凭据验证失败，保留原配置。")
    meters = [item for item in result["data"] if isinstance(item, dict) and str(item.get("deviceType")) == "2"]
    if len(meters) != 1:
        raise RuntimeError("未取得唯一电表，保留原配置。")
    value = meters[0].get("surplusAmount")
    if value is None:
        raise RuntimeError("新凭据未取得余额，保留原配置。")
    balance = Decimal(str(value))
    if not balance.is_finite():
        raise RuntimeError("余额格式无效，保留原配置。")
    return balance


def main():
    parser = argparse.ArgumentParser(description="Validate QFT credentials and prepare sync plans.")
    parser.add_argument("--capture", type=Path, help="Path to local JSONL request capture file.")
    parser.add_argument("--check-only", action="store_true", help="Validate without writing local sync plan.")
    parser.add_argument("--sync-github", action="store_true", help="Update GitHub Actions Secrets via gh CLI.")
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPO", ""), help="Target GitHub repo (owner/repo).")
    parser.add_argument("--account-id", default=os.environ.get("CLOUDFLARE_ACCOUNT_ID", ""), help="Cloudflare account ID.")
    parser.add_argument(
        "--script-name",
        default=os.environ.get("CLOUDFLARE_SCRIPT_NAME", "qft-electricity-monitor"),
        help="Cloudflare Worker script name.",
    )
    args = parser.parse_args()

    os.umask(0o077)
    PRIVATE.mkdir(exist_ok=True, mode=0o700)
    target = PRIVATE / "login.json"
    if args.capture:
        selected = None
        for line in args.capture.read_text().splitlines():
            entry = json.loads(line)
            url = urlsplit(entry.get("url", ""))
            if url.scheme == "https" and url.hostname == "qft.quanfangtongvip.com" and url.path == urlsplit(URL).path:
                selected = entry
        if not selected:
            raise RuntimeError("采集文件没有实际电费接口记录，未更改配置。")
        original = {k.lower(): v for k, v in selected.get("headers", {}).items()}
        if not original.get("token"):
            raise RuntimeError("采集文件缺少登录凭据，未更改配置。")
        headers = {
            "token": original["token"],
            "companyUrl": original.get("companyurl", ""),
            "Accept": "application/json",
            "Content-Type": "application/json; charset=UTF-8",
        }
    else:
        if not target.exists():
            raise RuntimeError("未找到本地凭据文件，请先传入 --capture。")
        headers = json.loads(target.read_text())["headers"]

    balance = validate(headers)
    print(f"凭据验证通过，当前余额 {balance:.2f} 元。")
    if args.check_only:
        print("仅验证，未更新任何配置。")
        return

    if target.exists():
        shutil.copyfile(target, PRIVATE / "login.previous.json")
        (PRIVATE / "login.previous.json").chmod(0o600)
    temporary = PRIVATE / "login.pending.json"
    temporary.write_text(
        json.dumps({"headers": headers, "saved_at": datetime.now(timezone.utc).isoformat()}, ensure_ascii=False)
    )
    temporary.chmod(0o600)
    temporary.replace(target)

    payload = {
        "account_id": args.account_id or "<YOUR_CLOUDFLARE_ACCOUNT_ID>",
        "script_name": args.script_name,
        "secrets": [{"name": "QFT_TOKEN", "type": "secret_text", "text": headers["token"]}],
        "company_url": headers.get("companyUrl", ""),
        "github_repository": args.repo or "<OWNER/REPO>",
    }
    plan_path = PRIVATE / "credential-sync-plan.local.json"
    plan_path.write_text(json.dumps(payload, ensure_ascii=False))
    plan_path.chmod(0o600)

    if args.sync_github:
        if not args.repo:
            raise RuntimeError("同步 GitHub Secrets 需要通过 --repo 或环境变量 GITHUB_REPO 指定目标仓库（如 owner/repo）。")
        values = {"QFT_TOKEN": headers["token"]}
        if headers.get("companyUrl"):
            values["QFT_COMPANY_URL"] = headers["companyUrl"]
        for name, value in values.items():
            result = subprocess.run(
                ["gh", "secret", "set", name, "--repo", args.repo],
                input=value,
                text=True,
                capture_output=True,
            )
            if result.returncode:
                raise RuntimeError("GitHub 更新失败：" + name + "；已保留本地新凭据及原凭据备份。")
        if not headers.get("companyUrl"):
            result = subprocess.run(
                ["gh", "secret", "list", "--repo", args.repo, "--json", "name"],
                capture_output=True,
                text=True,
                check=True,
            )
            if "QFT_COMPANY_URL" in {x["name"] for x in json.loads(result.stdout)}:
                subprocess.run(
                    ["gh", "secret", "delete", "QFT_COMPANY_URL", "--repo", args.repo],
                    check=True,
                    capture_output=True,
                )
        print("GitHub 的全房通凭据已同步。")
    print("本地凭据及同步计划已保存；请按 docs/credential-renewal.md 完成 Cloudflare Worker Secrets 同步并验证。")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Never echo HTTP headers, request bodies, or credential values.
        if isinstance(error, RuntimeError):
            print(str(error))
        else:
            print("凭据更新未完成：" + type(error).__name__ + "；未输出凭据。")
        raise SystemExit(1)
