"""Haber kaynaklarını toplayıp data/feeds.json dosyasına yazar.

GitHub Actions tarafından yarım saatte bir çalıştırılır. Herkese açık dosyaya
yalnızca başlık, bağlantı ve tarih yazılır; haber metni ya da özet yazılmaz.
"""

import calendar
import html
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import feedparser
import requests

ROOT = Path(__file__).resolve().parent.parent
MAX_AGE_S = 3 * 24 * 3600
PER_SOURCE = 20
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    "Accept": "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8",
    "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.8",
}


def clean(text):
    text = re.sub(r"<[^>]+>", " ", text or "")
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def fetch_rss(src):
    resp = requests.get(src["url"], headers=HEADERS, timeout=20)
    resp.raise_for_status()
    feed = feedparser.parse(resp.content)
    items = []
    for e in feed.entries:
        t = e.get("published_parsed") or e.get("updated_parsed")
        date = calendar.timegm(t) * 1000 if t else int(time.time() * 1000)
        items.append({"title": clean(e.get("title")), "link": e.get("link", ""), "date": date})
    return items


def fetch_hn(src):
    resp = requests.get(src["url"], headers=HEADERS, timeout=20)
    resp.raise_for_status()
    return [{
        "title": clean(h.get("title")),
        "link": h.get("url") or f"https://news.ycombinator.com/item?id={h['objectID']}",
        "date": int(h["created_at_i"]) * 1000,
    } for h in resp.json()["hits"]]


def collect(src):
    try:
        items = fetch_hn(src) if src["type"] == "hn" else fetch_rss(src)
        now_ms = time.time() * 1000
        items = [i for i in items if i["title"] and i["link"] and now_ms - i["date"] <= MAX_AGE_S * 1000]
        for i in items:
            i["date"] = min(i["date"], int(now_ms))
        items.sort(key=lambda i: i["date"], reverse=True)
        if not items:
            return src["id"], {"ok": False, "err": "Boş içerik"}
        return src["id"], {"ok": True, "items": items[:PER_SOURCE]}
    except Exception as exc:  # her kaynağın hatası ayrı raporlanır
        return src["id"], {"ok": False, "err": f"{type(exc).__name__}: {str(exc)[:120]}"}


def main():
    sources = json.loads((ROOT / "sources.json").read_text(encoding="utf-8"))["sources"]
    sources = [s for s in sources if s["cat"] != "acad"]
    with ThreadPoolExecutor(max_workers=16) as pool:
        results = dict(pool.map(collect, sources))
    out = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "sources": results,
    }
    target = ROOT / "data" / "feeds.json"
    target.parent.mkdir(exist_ok=True)
    target.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    ok = sum(1 for r in results.values() if r["ok"])
    print(f"{ok}/{len(results)} kaynak alındı")


if __name__ == "__main__":
    main()
