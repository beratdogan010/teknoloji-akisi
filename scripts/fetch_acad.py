"""Akademi alt başlıkları için OpenAlex'ten yayınları toplayıp data/acad.json dosyasına yazar.

OpenAlex API anahtarı GitHub Secrets'taki OPENALEX_API_KEY değişkeninden okunur.
Akademik yayınlar seyrek güncellendiği için toplama 8 saatte bir yapılır; arada
yayındaki dosya olduğu gibi yeniden kullanılır. Herkese açık dosyaya özet yazılmaz.
"""

import json
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / "data" / "acad.json"
LIVE_URL = "https://beratdogan010.github.io/teknoloji-akisi/data/acad.json"
API = "https://api.openalex.org"
KEY = os.environ.get("OPENALEX_API_KEY", "").strip()
REFRESH_HOURS = 8
ARXIV_SOURCE = "S4306400194"
KEEP_TOP = 30      # alt başlık başına en önemli kayıt sayısı
KEEP_NEW = 30      # alt başlık başına en yeni kayıt sayısı
KEEP_TR = 15       # alt başlık başına en yeni Türkçe kayıt sayısı (puanları düşük kaldığı için ayrıca tutulur)
MAX_AGE_DAYS = 370

session = requests.Session()
session.headers["User-Agent"] = "teknoloji-akisi (https://github.com/beratdogan010/teknoloji-akisi)"
if KEY:
    # Anahtar adres yerine başlıkta gönderilir; böylece hata mesajlarına ve kayıtlara hiçbir zaman girmez
    session.headers["Authorization"] = "Bearer " + KEY


def err_text(exc):
    """Hata mesajını adres ve parametre içermeyecek şekilde kısaltır."""
    resp = getattr(exc, "response", None)
    return f"HTTP {resp.status_code}" if resp is not None else type(exc).__name__


def get(path, params):
    for attempt in range(6):
        resp = session.get(API + path, params=params, timeout=40)
        if resp.status_code == 429 and attempt < 5:
            time.sleep(3 * 2 ** attempt)   # 3, 6, 12, 24, 48 saniye
            continue
        resp.raise_for_status()
        return resp.json()


def day(delta_days=0):
    return (datetime.now(timezone.utc) - timedelta(days=delta_days)).date().isoformat()


def query(src, kind):
    sel = src["sel"]
    f = ["primary_topic.field.id:" + sel[1:] if sel.startswith("f") else "primary_topic.subfield.id:" + sel,
         "to_publication_date:" + day()]
    sort, n = "publication_date:desc", 25
    if kind == "pre":
        f.append("primary_location.source.id:" + ARXIV_SOURCE)
    else:
        f += ["language:" + ("tr" if kind == "tr" else "en"), "type:article|conference-paper",
              "primary_location.source.type:" + ("conference" if kind == "conf" else "journal|conference")]
        if kind in ("top", "conf"):
            f.append("from_publication_date:" + day(365 if kind == "conf" else 180))
            sort, n = "cited_by_count:desc", 30
    if src["q"] and kind != "tr":
        f.append("title_and_abstract.search:" + src["q"])
    data = get("/works", {"filter": ",".join(f), "sort": sort, "per_page": n,
                          "select": "id,doi,title,publication_date,cited_by_count,primary_location"})
    items = []
    for w in data.get("results", []):
        loc = w.get("primary_location") or {}
        s = loc.get("source") or {}
        if not w.get("title") or not w.get("publication_date"):
            continue
        items.append({
            "title": w["title"],
            "link": w.get("doi") or loc.get("landing_page_url") or w["id"],
            "date": int(datetime.fromisoformat(w["publication_date"]).replace(tzinfo=timezone.utc).timestamp() * 1000),
            "cites": w.get("cited_by_count") or 0,
            "venue": "arXiv ön baskı" if kind == "pre" else s.get("display_name", ""),
            "venueId": (s.get("id") or "").rsplit("/", 1)[-1],
            "vtype": "preprint" if kind == "pre" else s.get("type", ""),
            "core": bool(s.get("is_core")),
            "lang": "tr" if kind == "tr" else "en",
        })
    return items


def collect(src):
    kinds = ["new", "top", "conf", "pre"]
    if not src["q"] and not src["sel"].startswith("f"):
        kinds.append("tr")
    items, errors = {}, []
    for kind in kinds:
        try:
            for it in query(src, kind):
                items.setdefault(it["link"], it)
        except Exception as exc:
            errors.append(f"{kind}: {err_text(exc)}")
    return src["id"], list(items.values()), errors


def score(it, venues, now_ms):
    m = venues.get(it["venueId"], 0)
    fresh = math.exp(-(now_ms - it["date"]) / (60 * 864e5))
    return 1.2 * math.log1p(m) + math.log1p(it["cites"]) + 1.5 * fresh + (0.5 if it["core"] else 0)


def fetch_venues(ids):
    venues = {}
    ids = sorted(ids)
    for i in range(0, len(ids), 50):
        chunk = ids[i:i + 50]
        try:
            data = get("/sources", {"filter": "openalex:" + "|".join(chunk), "per_page": 50,
                                    "select": "id,summary_stats"})
            for r in data.get("results", []):
                venues[r["id"].rsplit("/", 1)[-1]] = round((r.get("summary_stats") or {}).get("2yr_mean_citedness") or 0, 2)
        except Exception as exc:
            print("Yayın yeri bilgisi alınamadı:", err_text(exc))
    return venues


def live_is_fresh():
    """Yayındaki dosya 8 saatten yeniyse onu kullanır."""
    if os.environ.get("FORCE_ACAD") == "1":
        return False
    try:
        resp = session.get(LIVE_URL, timeout=30)
        resp.raise_for_status()
        data = resp.json()
        age = datetime.now(timezone.utc) - datetime.fromisoformat(data["generated"])
        if age < timedelta(hours=REFRESH_HOURS):
            TARGET.parent.mkdir(exist_ok=True)
            TARGET.write_text(resp.text, encoding="utf-8")
            print(f"Akademi verisi {age} önce toplanmış, yeniden kullanılıyor.")
            return True
    except Exception as exc:
        print("Yayındaki akademi dosyası okunamadı:", err_text(exc))
    return False


def main():
    if live_is_fresh():
        return
    if not KEY:
        print("Uyarı: OPENALEX_API_KEY tanımlı değil, anahtarsız kota çok düşüktür.")
    sources = json.loads((ROOT / "sources.json").read_text(encoding="utf-8"))["sources"]
    sources = [s for s in sources if s["cat"] == "acad"]
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(collect, sources))

    now_ms = time.time() * 1000
    venue_ids = {it["venueId"] for _, items, _ in results for it in items if it["venueId"]}
    venues = fetch_venues(venue_ids)

    out_sources, used_venues = {}, set()
    for sid, items, errors in results:
        items = [it for it in items if now_ms - it["date"] <= MAX_AGE_DAYS * 864e5]
        best = sorted(items, key=lambda it: score(it, venues, now_ms), reverse=True)[:KEEP_TOP]
        newest = sorted(items, key=lambda it: it["date"], reverse=True)[:KEEP_NEW]
        turkish = sorted((it for it in items if it["lang"] == "tr"), key=lambda it: it["date"], reverse=True)[:KEEP_TR]
        keep = {it["link"]: it for it in best + newest + turkish}
        if keep:
            out_sources[sid] = {"ok": True, "items": list(keep.values())}
            used_venues.update(it["venueId"] for it in keep.values() if it["venueId"])
        else:
            out_sources[sid] = {"ok": False, "err": "; ".join(errors) or "Boş içerik"}

    out = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "venues": {v: venues[v] for v in used_venues if v in venues},
        "sources": out_sources,
    }
    TARGET.parent.mkdir(exist_ok=True)
    TARGET.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    ok = sum(1 for r in out_sources.values() if r["ok"])
    print(f"{ok}/{len(out_sources)} alt başlık alındı, {len(out['venues'])} yayın yeri")


if __name__ == "__main__":
    main()
