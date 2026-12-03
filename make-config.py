#!/usr/bin/env python3
"""根据部署地址生成 .mireosource 配置文件和 mireo:// 深链。"""
import json
import sys
from urllib.parse import quote

NAME = "五平台聚合音源"


def build(base_url: str, api_key: str = "") -> None:
    base_url = base_url.strip().rstrip("/")
    if not base_url.startswith(("http://", "https://")):
        raise SystemExit("baseURL 必须以 http:// 或 https:// 开头")

    auth = {"type": "none"} if not api_key else {"type": "apiKey", "token": api_key}
    config = {"schema": "mireo.source.v1", "name": NAME, "baseURL": base_url, "auth": auth}

    with open("mireo-5in1.mireosource", "w", encoding="utf-8") as f:
        json.dump(config, f, ensure_ascii=False, indent=2)
    print("已生成 mireo-5in1.mireosource:\n")
    print(json.dumps(config, ensure_ascii=False, indent=2))

    link = (
        f"mireo://source/add?v=1&name={quote(NAME)}"
        f"&baseURL={quote(base_url, safe='')}"
        f"&authType={'apiKey' if api_key else 'none'}"
    )
    if api_key:
        link += f"&token={quote(api_key, safe='')}"
    print("\n深链（在 iPhone Safari 打开）:\n")
    print(link)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("用法: python3 make-config.py <你的worker地址> [API_KEY]")
    build(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
