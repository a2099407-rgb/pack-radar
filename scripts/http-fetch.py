#!/usr/bin/env python3
"""GET product pages with optional Chrome-like TLS (curl_cffi) and proxy env."""
import os
import random
import sys
import urllib.error
import urllib.request

UA_POOL = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1",
]

LANG_POOL = ["en-GB,en;q=0.9", "en-GB,en;q=0.8", "en-GB,en-US;q=0.8,en;q=0.6"]


def headers():
    return {
        "User-Agent": random.choice(UA_POOL),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
        "Accept-Language": random.choice(LANG_POOL),
        "Cache-Control": "no-cache",
        "Pragma": "no-cache",
    }


def proxy_url():
    return os.environ.get("PACK_RADAR_PROXY") or os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY")


def fetch_cffi(url, timeout):
    from curl_cffi import requests as cfreq

    proxies = None
    proxy = proxy_url()
    if proxy:
        proxies = {"http": proxy, "https": proxy}
    res = cfreq.get(
        url,
        headers=headers(),
        timeout=timeout,
        impersonate=random.choice(["chrome124", "chrome131", "safari17_0"]),
        proxies=proxies,
        allow_redirects=True,
    )
    return res.status_code, res.content or b""


def fetch_urllib(url, timeout):
    req = urllib.request.Request(url, headers=headers())
    proxy = proxy_url()
    if proxy:
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": proxy, "https": proxy})
        )
        with opener.open(req, timeout=timeout) as res:
            return res.status, res.read()
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.status, res.read()


def main():
    if len(sys.argv) < 2:
        sys.stdout.buffer.write(b"0\n")
        return 1
    url = sys.argv[1]
    timeout = float(sys.argv[2]) if len(sys.argv) > 2 else 10.0
    try:
        try:
            status, body = fetch_cffi(url, timeout)
        except Exception:
            status, body = fetch_urllib(url, timeout)
        sys.stdout.buffer.write(f"{status}\n".encode("ascii") + body)
        return 0
    except urllib.error.HTTPError as err:
        sys.stdout.buffer.write(f"{err.code}\n".encode("ascii") + (err.read() or b""))
        return 0
    except Exception:
        sys.stdout.buffer.write(b"0\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
