#!/usr/bin/env python3
"""
clearkey_store.py
Store ClearKey berbasis database per-channel hasil build_clearkey_db.py di GitHub.
"""

from __future__ import annotations

import base64
import os
import time
from typing import Any
from urllib.parse import urljoin

import requests

DEFAULT_INDEX_URL = (
    "https://raw.githubusercontent.com/herycp/replay-abema/refs/heads/main/dist/clearkey/index.json"
)
DEFAULT_BASE_URL = (
    "https://raw.githubusercontent.com/herycp/replay-abema/refs/heads/main/dist/clearkey/"
)


def norm_b64url(val: str) -> str:
    s = str(val or "").strip()
    if not s:
        return ""
    hx = s.replace("-", "")
    if len(hx) == 32 and all(c in "0123456789abcdefABCDEF" for c in hx):
        return base64.urlsafe_b64encode(bytes.fromhex(hx)).decode("ascii").rstrip("=")
    padded = s.replace("-", "+").replace("_", "/")
    padded += "=" * ((4 - len(padded) % 4) % 4)
    try:
        raw = base64.b64decode(padded, validate=False)
        if len(raw) == 16:
            return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    except Exception:
        pass
    return s.rstrip("=")


class ClearKeyStore:
    def __init__(
        self,
        index_url: str | None = None,
        base_url: str | None = None,
        ttl_sec: int | None = None,
        github_token: str | None = None,
    ) -> None:
        self.index_url = (index_url or os.getenv("CLEARKEY_INDEX_URL") or DEFAULT_INDEX_URL).strip()
        self.base_url = (base_url or os.getenv("CLEARKEY_BASE_URL") or DEFAULT_BASE_URL).strip()
        self.ttl_sec = int(ttl_sec if ttl_sec is not None else (os.getenv("CLEARKEY_CACHE_TTL_SEC") or "600"))

        self._session = requests.Session()
        self._session.headers.update({"User-Agent": "koyeb-clearkey-store/1.0"})
        tok = (github_token or os.getenv("GITHUB_TOKEN") or "").strip()
        if tok:
            self._session.headers["Authorization"] = f"Bearer {tok}"

        self._index_doc: dict[str, Any] = {}
        self._index_exp: float = 0.0
        self._channels: dict[str, tuple[float, dict[str, Any]]] = {}

    def invalidate(self, channel_id: str | None = None) -> None:
        if channel_id:
            self._channels.pop(channel_id, None)
        else:
            self._index_exp = 0.0
            self._channels.clear()

    def _get_index(self, force: bool = False) -> dict[str, Any]:
        now = time.monotonic()
        if not force and self._index_doc and now < self._index_exp:
            return self._index_doc
        resp = self._session.get(self.index_url, timeout=20)
        resp.raise_for_status()
        doc = resp.json() or {}
        if isinstance(doc, dict):
            self._index_doc = doc
            self._index_exp = now + max(30, self.ttl_sec)
        return self._index_doc

    def get_channel(self, channel_id: str, force: bool = False) -> dict[str, Any]:
        cid = str(channel_id or "").strip()
        if not cid:
            return {}
        now = time.monotonic()
        cached = self._channels.get(cid)
        if not force and cached and now < cached[0]:
            return cached[1]

        idx = self._get_index()
        ch_meta = ((idx.get("channels") or {}).get(cid)) or {}
        rel_file = str(ch_meta.get("file") or f"channels/{cid}.json")
        url = urljoin(self.base_url.rstrip("/") + "/", rel_file.lstrip("/"))

        resp = self._session.get(url, timeout=20)
        if resp.status_code == 404:
            return {}
        resp.raise_for_status()
        doc = resp.json() or {}
        if isinstance(doc, dict):
            self._channels[cid] = (now + max(30, self.ttl_sec), doc)
            return doc
        return {}

    def resolve_channel_id(
        self,
        channel_id: str | None = None,
        slot_id: str | None = None,
        program_id: str | None = None,
    ) -> str:
        if channel_id:
            return str(channel_id).strip()
        idx = self._get_index()
        if slot_id:
            cid = (idx.get("slot_to_channel") or {}).get(str(slot_id).strip())
            if cid:
                return str(cid)
        if program_id:
            cid = (idx.get("program_to_channel") or {}).get(str(program_id).strip())
            if cid:
                return str(cid)
        return ""

    def get_keys_jwk(
        self,
        channel_id: str | None = None,
        slot_id: str | None = None,
        program_id: str | None = None,
        kids: list[str] | None = None,
    ) -> dict[str, Any]:
        cid = self.resolve_channel_id(channel_id=channel_id, slot_id=slot_id, program_id=program_id)
        ch_doc = self.get_channel(cid) if cid else {}

        collected: dict[str, dict[str, str]] = {}

        def add_items(items: list[Any]) -> None:
            for it in items or []:
                if not isinstance(it, dict):
                    continue
                kid = norm_b64url(str(it.get("kid") or ""))
                k = norm_b64url(str(it.get("k") or ""))
                if kid and k:
                    collected[kid] = {"kty": "oct", "kid": kid, "k": k}

        # 1. Exact slot_id
        if slot_id:
            srec = (ch_doc.get("slots") or {}).get(str(slot_id).strip()) or {}
            add_items(srec.get("keys") or [])

        # 2. Exact program_id (fallback jika slot tidak ada / kurang)
        if not collected and program_id:
            prec = (ch_doc.get("programs") or {}).get(str(program_id).strip()) or {}
            add_items(prec.get("keys") or [])

        # 3. Filter berdasarkan KID yang diminta player (dari kid_index / live_vod_keys)
        wanted = [norm_b64url(x) for x in (kids or []) if norm_b64url(x)]
        kid_index = ch_doc.get("kid_index") or {}
        if wanted:
            matched: list[dict[str, str]] = []
            for wk in wanted:
                if wk in collected:
                    matched.append(collected[wk])
                elif wk in kid_index:
                    matched.append({"kty": "oct", "kid": wk, "k": norm_b64url(str(kid_index[wk]))})
            return {"keys": matched}

        # 4. Fallback terakhir: live_vod_keys channel
        if not collected:
            add_items(ch_doc.get("live_vod_keys") or [])

        return {"keys": list(collected.values())}
