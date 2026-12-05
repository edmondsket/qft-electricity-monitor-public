#!/usr/bin/env python3
"""Independent QFT query on GitHub-hosted runners. Stdlib only; no local files."""
from datetime import datetime, timezone, timedelta
from decimal import Decimal, InvalidOperation
import json
import os
from pathlib import Path
import ssl
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, build_opener, HTTPSHandler, HTTPRedirectHandler

QFT_URL = "https://qft.quanfangtongvip.com/api/wechat/smart/device/detail?deviceType=2"
PUSH_URL = "https://api.pushover.net/1/messages.json"
SHANGHAI = timezone(timedelta(hours=8))


class MonitorError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def api(url, headers=None, body=None):
    request = Request(url, headers={"User-Agent": "qft-electricity-monitor/1.0", **(headers or {})}, data=body,
                      method="POST" if body is not None else "GET")
    opener = build_opener(NoRedirect(), HTTPSHandler(context=ssl.create_default_context()))
    with opener.open(request, timeout=20) as response:
        raw = response.read(2 * 1024 * 1024 + 1)
        if len(raw) > 2 * 1024 * 1024:
            raise MonitorError("RESPONSE_TOO_LARGE")
        return json.loads(raw)


def query_balance():
    for attempt in range(3):
        try:
            result = api(QFT_URL, {"token": os.environ["QFT_TOKEN"],
                                  "companyUrl": os.environ.get("QFT_COMPANY_URL", ""),
                                  "Accept": "application/json"})
            if result.get("code") in [401, 402]:
                raise MonitorError("AUTH_EXPIRED")
            if result.get("code") != 200:
                message = str(result.get("message") or result.get("msg") or "")
                if result.get("code") == 300 and ("电表" in message and "升级" in message or "更新APP版本" in message):
                    raise MonitorError("METER_UPGRADE_REQUIRED")
                raise MonitorError("UPSTREAM_API_" + str(result.get("code")))
            data = result.get("data")
            if not isinstance(data, list):
                raise MonitorError("INVALID_BALANCE")
            meters = [item for item in data if isinstance(item, dict) and str(item.get("deviceType")) == "2"]
            if len(meters) != 1:
                raise MonitorError("AMBIGUOUS_ELECTRICITY_METERS" if meters else "ELECTRICITY_METER_NOT_FOUND")
            amount = meters[0].get("surplusAmount")
            if amount is None or isinstance(amount, bool):
                raise MonitorError("INVALID_BALANCE")
            value = Decimal(str(amount))
            if not value.is_finite() or value * 100 != (value * 100).to_integral_value():
                raise MonitorError("INVALID_BALANCE")
            return int(value * 100)
        except HTTPError as error:
            code = "AUTH_EXPIRED" if error.code in [401, 403] else "QUERY_HTTP_ERROR"
        except MonitorError as error:
            code = str(error)
        except (URLError, TimeoutError, ValueError, InvalidOperation, AttributeError):
            code = "QUERY_NETWORK_OR_RESPONSE_ERROR"
        if code in ["AUTH_EXPIRED", "INVALID_BALANCE", "METER_UPGRADE_REQUIRED", "AMBIGUOUS_ELECTRICITY_METERS", "ELECTRICITY_METER_NOT_FOUND"] or attempt == 2:
            raise MonitorError(code)
        time.sleep(attempt + 1)


def push(title, message, priority=0):
    data = urlencode({"token": os.environ["PUSHOVER_APP_TOKEN"],
                      "user": os.environ["PUSHOVER_USER_KEY"],
                      "device": os.environ.get("PUSHOVER_DEVICE", "iphone"),
                      "title": title, "message": message, "priority": priority}).encode()
    result = api(PUSH_URL, {"Content-Type": "application/x-www-form-urlencoded"}, data)
    if result.get("status") != 1:
        raise MonitorError("PUSH_REJECTED")


def primary_state():
    try:
        return api(os.environ["MONITOR_BASE_URL"].rstrip("/") + "/status",
                   {"Authorization": "Bearer " + os.environ["MONITOR_API_KEY"]})
    except Exception:
        return {}


def main():
    mode = os.environ.get("MONITOR_MODE", "live")
    if mode not in ["live", "dry-run", "simulate-low", "simulate-expired", "simulate-primary-missing"]:
        raise MonitorError("INVALID_MODE")
    test = mode != "live"
    now = datetime.now(SHANGHAI)
    date = now.strftime("%Y-%m-%d")
    result = {"date": date, "queried_at": now.isoformat(), "source": "github",
              "test": test, "query_ok": False, "notification_ok": False,
              "threshold_yuan": 10}
    primary = primary_state()
    if mode == "simulate-primary-missing":
        primary = {}
    primary_ok = primary.get("date") == date and primary.get("query_ok") is True and primary.get("push_accepted") is True
    result["primary_ok"] = primary_ok
    result["primary"] = {k: primary.get(k) for k in ["date", "queried_at", "query_ok", "push_accepted", "below_threshold", "error_code"]}
    prefix = "[测试] " if test else ""
    try:
        if mode == "simulate-expired":
            raise MonitorError("AUTH_EXPIRED")
        cents = 999 if mode == "simulate-low" else query_balance()
        low = cents < 1000
        result.update(query_ok=True, balance_yuan=cents / 100, below_threshold=low)
        need_push = not primary_ok or (low and not primary.get("below_threshold"))
        if mode == "simulate-low":
            need_push = True
        if mode != "dry-run" and need_push:
            title = prefix + ("全房通电费低余额提醒" if low else "全房通电费备用日报")
            message = ("本次是测试，不代表真实异常。\n" if test else "") + f"电费余额：{cents / 100:.2f} 元\n日期：{date}\n来源：GitHub 独立补查"
            push(title, message, 1 if low else 0)
            result["backup_push_accepted"] = True
            result["notification_ok"] = True
        else:
            result["notification_ok"] = primary_ok
            result["backup_push_skipped"] = True
    except Exception as error:
        code = str(error) if isinstance(error, MonitorError) else "QUERY_OR_PUSH_FAILED"
        result["error_code"] = code
        if mode != "dry-run" and not primary_ok and not result.get("query_ok"):
            try:
                push(prefix + "全房通电费监控异常",
                     ("故障模拟，非真实异常。\n" if test else "") + "主任务和备用查询均未取得可靠余额。\n" +
                     ("登录凭据失效，需要更新。" if code == "AUTH_EXPIRED" else "请检查查询或通知服务。"), 1)
                result["error_push_accepted"] = True
            except Exception:
                result["push_error"] = True
    directory = Path("status")
    directory.mkdir(exist_ok=True)
    target = directory / ("test-latest.json" if test else "latest.json")
    target.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({k: result.get(k) for k in ["date", "test", "query_ok", "primary_ok", "notification_ok", "error_code"]}, ensure_ascii=False))
    if not result["query_ok"] or (not test and not result["notification_ok"]):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
