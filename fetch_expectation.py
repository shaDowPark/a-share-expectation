#!/usr/bin/env python3
"""
A股预期差研判看板 · 多源数据采集与量化打分引擎 (fetch_expectation.py)
==========================================================================
基于「基本面预期 + 信息面催化」双引擎均衡建模，计算每只标的的综合预期分、
市场已定价程度与预期差象限（黄金预期差 / 主升共振 / 预期萌芽 / 风险警示）。

数据源（全部免费公开接口，仅依赖 Python 3 标准库）：
  1. 东方财富数据中心 · 业绩预告 (RPT_PUBLIC_OP_NEWPREDICT)
  2. 东方财富数据中心 · 业绩快报 (RPT_FCI_PERFORMANCEE)
  3. 东方财富研报中心 · 个股研报（首次覆盖 / 评级上调 / 盈利预测 EPS）
  4. 东方财富研报中心 · 行业研报精选
  5. 东方财富数据中心 · 机构调研明细与聚合成度 (RPT_ORG_SURVEYNEW)
  6. 东方财富公告中心 · 最新重大公司公告（规则引擎自动分级与排雷）
  7. 东方财富数据中心 · 重要股东增减持 (RPT_SHARE_HOLDER_INCREASE)
  8. 东方财富数据中心 · 未来 30 天限售股解禁排雷 (RPT_LIFT_STAGE)
  9. 财联社公开日历 · 未来重磅产业/宏观潜伏事件日历
 10. 东方财富 7x24 快讯 · 盘中/盘后重磅电报催化
 11. 东方财富批量行情 · 实时价、今日/5日/20日/60日涨幅、PE/PB、市值、所属行业

运行方式：
  python3 fetch_expectation.py
  python3 fetch_expectation.py --out data.json --fallback-js data-fallback.js
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

BEIJING_TZ = timezone(timedelta(hours=8))

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Accept-Encoding": "gzip",
    "Referer": "https://data.eastmoney.com/",
}


# ---------------------------------------------------------------------------
# 通用工具函数
# ---------------------------------------------------------------------------
def now_bj() -> datetime:
    return datetime.now(BEIJING_TZ)


def http_request(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    timeout: int = 16,
    retries: int = 2,
) -> bytes:
    req_headers = dict(DEFAULT_HEADERS)
    if headers:
        req_headers.update(headers)
    last_err: Exception | None = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers=req_headers, method="GET")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding", "").lower() == "gzip":
                    raw = gzip.decompress(raw)
                return raw
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(0.8 + attempt * 0.7)
    raise RuntimeError(f"HTTP GET failed ({url[:110]}): {last_err}")


def http_json(url: str, *, headers: dict[str, str] | None = None, timeout: int = 16) -> Any:
    raw = http_request(url, headers=headers, timeout=timeout)
    return json.loads(raw.decode("utf-8", errors="replace"))


def normalize_a_code(raw: str) -> str | None:
    """标准化 A 股代码为 SH/SZ/BJ + 6 位数字；非 A 股返回 None。"""
    if not raw:
        return None
    s = str(raw).strip().upper()
    prefix = ""
    digits = ""

    if s.startswith(("SH", "SZ", "BJ")) and len(s) >= 8 and s[2:8].isdigit():
        prefix, digits = s[:2], s[2:8]
    elif "." in s:
        parts = s.split(".")
        if len(parts) == 2 and parts[0].isdigit() and len(parts[0]) == 6:
            digits = parts[0]
            suf = parts[1]
            if suf in ("SH", "SS"):
                prefix = "SH"
            elif suf == "SZ":
                prefix = "SZ"
            elif suf == "BJ":
                prefix = "BJ"
        elif len(parts) == 2 and parts[1].isdigit() and len(parts[1]) == 6:
            digits = parts[1]
            if parts[0] == "1":
                prefix = "SH"
            elif parts[0] == "0":
                prefix = "SZ"
    elif s.isdigit() and len(s) == 6:
        digits = s

    if not digits or len(digits) != 6 or digits.startswith("399"):
        return None

    if not prefix:
        if digits.startswith(("60", "68")):
            prefix = "SH"
        elif digits.startswith(("00", "30")):
            prefix = "SZ"
        elif digits.startswith(("43", "83", "87", "88", "92")):
            prefix = "BJ"
        else:
            return None
    else:
        # 过滤非正股（如 B 股/债券/基金）
        if prefix == "SH" and not digits.startswith(("60", "68")):
            return None
        if prefix == "SZ" and not digits.startswith(("00", "30")):
            return None
        if prefix == "BJ" and not digits.startswith(("43", "83", "87", "88", "92")):
            return None

    return f"{prefix}{digits}"


def code_to_secid(code: str) -> str:
    prefix = code[:2]
    digits = code[2:]
    return f"1.{digits}" if prefix == "SH" else f"0.{digits}"


def to_float(val: Any, digits: int = 2) -> float | None:
    if val is None or val == "" or val == "-":
        return None
    try:
        if isinstance(val, str):
            val = val.replace("%", "").replace(",", "").strip()
        num = float(val)
        if math.isnan(num) or math.isinf(num):
            return None
        return round(num, digits)
    except (ValueError, TypeError):
        return None


def fmt_date(val: Any) -> str:
    if not val:
        return ""
    s = str(val).strip()
    return s[:10] if len(s) >= 10 else s


def days_ago(date_str: str, today: datetime) -> int | None:
    if not date_str:
        return None
    try:
        dt = datetime.strptime(date_str[:10], "%Y-%m-%d").replace(tzinfo=BEIJING_TZ)
        return (today.date() - dt.date()).days
    except ValueError:
        return None


def days_until(date_str: str, today: datetime) -> int | None:
    d = days_ago(date_str, today)
    return -d if d is not None else None


# ---------------------------------------------------------------------------
# 数据源 1：业绩预告 (RPT_PUBLIC_OP_NEWPREDICT)
# ---------------------------------------------------------------------------
def fetch_earnings_forecasts(limit: int = 180) -> list[dict[str, Any]]:
    url = "https://datacenter-web.eastmoney.com/api/data/v1/get?" + urllib.parse.urlencode({
        "reportName": "RPT_PUBLIC_OP_NEWPREDICT",
        "columns": "ALL",
        "pageSize": limit,
        "pageNumber": 1,
        "sortColumns": "NOTICE_DATE,SECURITY_CODE",
        "sortTypes": "-1,-1",
    })
    payload = http_json(url)
    rows = ((payload.get("result") or {}).get("data")) or []
    seen: set[str] = set()
    items: list[dict[str, Any]] = []

    for r in rows:
        # 仅保留「归母净利润/净利润」为主，避免同一公司同时多条营收/扣非重复
        fin_name = str(r.get("PREDICT_FINANCE") or "")
        code = normalize_a_code(r.get("SECUCODE") or r.get("SECURITY_CODE") or "")
        if not code:
            continue
        if code in seen and "归属于上市公司股东的净利润" not in fin_name:
            continue

        seen.add(code)
        amp_low = to_float(r.get("ADD_AMP_LOWER"))
        amp_high = to_float(r.get("ADD_AMP_UPPER"))
        amp_mid = to_float(r.get("INCREASE_JZ"))
        if amp_mid is None and amp_low is not None and amp_high is not None:
            amp_mid = round((amp_low + amp_high) / 2.0, 2)
        elif amp_mid is None:
            amp_mid = amp_low if amp_low is not None else amp_high

        amt_low = to_float(r.get("PREDICT_AMT_LOWER"))
        amt_high = to_float(r.get("PREDICT_AMT_UPPER"))
        amt_mid = to_float(r.get("FORECAST_JZ"))

        ptype = str(r.get("PREDICT_TYPE") or "").strip()
        positive = ptype in ("预增", "扭亏", "略增", "续盈")
        negative = ptype in ("预减", "首亏", "续亏", "略减", "增亏")

        items.append({
            "code": code,
            "name": str(r.get("SECURITY_NAME_ABBR") or "").strip(),
            "notice_date": fmt_date(r.get("NOTICE_DATE")),
            "report_date": fmt_date(r.get("REPORT_DATE")),
            "predict_type": ptype or "不确定",
            "finance_metric": fin_name or "净利润",
            "amp_low": amp_low,
            "amp_high": amp_high,
            "amp_mid": amp_mid,
            "amt_low_wan": round(amt_low / 1e4, 1) if amt_low is not None else None,
            "amt_high_wan": round(amt_high / 1e4, 1) if amt_high is not None else None,
            "amt_mid_wan": round(amt_mid / 1e4, 1) if amt_mid is not None else None,
            "content": str(r.get("PREDICT_CONTENT") or "").strip(),
            "reason": str(r.get("CHANGE_REASON_EXPLAIN") or "").strip(),
            "direction": "positive" if positive else ("negative" if negative else "neutral"),
            "source_kind": "业绩预告",
        })
    return items


# ---------------------------------------------------------------------------
# 数据源 2：业绩快报 (RPT_FCI_PERFORMANCEE)
# ---------------------------------------------------------------------------
def fetch_earnings_express(limit: int = 80) -> list[dict[str, Any]]:
    url = "https://datacenter-web.eastmoney.com/api/data/v1/get?" + urllib.parse.urlencode({
        "reportName": "RPT_FCI_PERFORMANCEE",
        "columns": "ALL",
        "pageSize": limit,
        "pageNumber": 1,
        "sortColumns": "UPDATE_DATE,SECURITY_CODE",
        "sortTypes": "-1,-1",
    })
    payload = http_json(url)
    rows = ((payload.get("result") or {}).get("data")) or []
    items: list[dict[str, Any]] = []
    seen: set[str] = set()

    for r in rows:
        code = normalize_a_code(r.get("SECURITY_CODE") or "")
        if not code or code in seen:
            continue
        seen.add(code)
        np_yoy = to_float(r.get("PARENT_NETPROFIT_YOY") or r.get("YSTZ") or r.get("DJ_NETPROFIT_YOY"))
        rev_yoy = to_float(r.get("TOTAL_OPERATE_INCOME_YOY") or r.get("TOI_YOY"))
        np_val = to_float(r.get("PARENT_NETPROFIT"))
        np_sq = to_float(r.get("PARENT_NETPROFIT_SQ"))
        if np_yoy is None and np_val is not None and np_sq is not None and abs(np_sq) > 1e3:
            np_yoy = round((np_val - np_sq) / abs(np_sq) * 100.0, 2)

        ptype = "快报高增" if (np_yoy is not None and np_yoy >= 30) else (
            "快报增长" if (np_yoy is not None and np_yoy > 0) else (
                "快报下滑" if (np_yoy is not None and np_yoy < 0) else "业绩快报"
            )
        )
        direction = "positive" if (np_yoy is not None and np_yoy > 0) else (
            "negative" if (np_yoy is not None and np_yoy < 0) else "neutral"
        )
        items.append({
            "code": code,
            "name": str(r.get("SECURITY_NAME_ABBR") or "").strip(),
            "notice_date": fmt_date(r.get("UPDATE_DATE")),
            "report_date": fmt_date(r.get("REPORT_DATE")),
            "predict_type": ptype,
            "finance_metric": "快报归母净利",
            "amp_low": np_yoy,
            "amp_high": np_yoy,
            "amp_mid": np_yoy,
            "rev_yoy": rev_yoy,
            "amt_mid_wan": round(np_val / 1e4, 1) if np_val is not None else None,
            "content": f"业绩快报归母净利 {round(np_val/1e8, 2)} 亿元" if np_val is not None else "已发布最新业绩快报",
            "reason": "",
            "direction": direction,
            "source_kind": "业绩快报",
        })
    return items


# ---------------------------------------------------------------------------
# 数据源 3 & 4：东方财富个股研报 & 行业研报 (reportapi.eastmoney.com)
# ---------------------------------------------------------------------------
RATING_CHANGE_MAP = {
    "0": "上调",
    "1": "下调",
    "2": "首次覆盖",
    "3": "维持",
    "4": "无",
}


def fetch_stock_reports(today: datetime, days: int = 21, max_pages: int = 3) -> list[dict[str, Any]]:
    begin_str = (today - timedelta(days=days)).strftime("%Y-%m-%d")
    end_str = today.strftime("%Y-%m-%d")
    items: list[dict[str, Any]] = []

    for page in range(1, max_pages + 1):
        url = "https://reportapi.eastmoney.com/report/list?" + urllib.parse.urlencode({
            "industryCode": "*",
            "pageSize": 100,
            "industry": "*",
            "rating": "",
            "ratingChange": "",
            "beginTime": begin_str,
            "endTime": end_str,
            "pageNo": page,
            "fields": "",
            "qType": 0,
            "orgCode": "",
            "code": "*",
            "rcode": "",
        })
        payload = http_json(url)
        rows = payload.get("data") or []
        if not rows:
            break
        for r in rows:
            code = normalize_a_code(r.get("stockCode") or "")
            if not code:
                continue
            rc_raw = str(r.get("ratingChange") if r.get("ratingChange") is not None else "")
            rc_label = RATING_CHANGE_MAP.get(rc_raw, "")
            eps_this = to_float(r.get("predictThisYearEps"))
            eps_next = to_float(r.get("predictNextYearEps"))
            pe_this = to_float(r.get("predictThisYearPe"))
            pe_next = to_float(r.get("predictNextYearPe"))
            eps_growth = None
            if eps_this is not None and eps_next is not None and eps_this > 0.05:
                eps_growth = round((eps_next - eps_this) / abs(eps_this) * 100.0, 1)

            info_code = str(r.get("infoCode") or "").strip()
            items.append({
                "code": code,
                "name": str(r.get("stockName") or "").strip(),
                "title": str(r.get("title") or "").strip(),
                "org": str(r.get("orgSName") or r.get("orgName") or "").strip(),
                "industry": str(r.get("indvInduName") or r.get("industryName") or "").strip(),
                "publish_date": fmt_date(r.get("publishDate")),
                "rating": str(r.get("emRatingName") or "").strip(),
                "rating_change": rc_label,
                "eps_this": eps_this,
                "eps_next": eps_next,
                "pe_this": pe_this,
                "pe_next": pe_next,
                "eps_growth": eps_growth,
                "url": f"https://data.eastmoney.com/report/zw_stock.jshtml?infocode={info_code}" if info_code else "",
            })
        if len(rows) < 100:
            break
    return items


def fetch_industry_reports(today: datetime, days: int = 14, limit: int = 45) -> list[dict[str, Any]]:
    begin_str = (today - timedelta(days=days)).strftime("%Y-%m-%d")
    end_str = today.strftime("%Y-%m-%d")
    url = "https://reportapi.eastmoney.com/report/list?" + urllib.parse.urlencode({
        "industryCode": "*",
        "pageSize": limit,
        "industry": "*",
        "rating": "",
        "ratingChange": "",
        "beginTime": begin_str,
        "endTime": end_str,
        "pageNo": 1,
        "fields": "",
        "qType": 1,
        "orgCode": "",
    })
    payload = http_json(url)
    rows = payload.get("data") or []
    items: list[dict[str, Any]] = []
    for r in rows:
        info_code = str(r.get("infoCode") or "").strip()
        items.append({
            "title": str(r.get("title") or "").strip(),
            "industry": str(r.get("industryName") or r.get("indvInduName") or "").strip(),
            "org": str(r.get("orgSName") or r.get("orgName") or "").strip(),
            "rating": str(r.get("emRatingName") or "").strip(),
            "rating_change": RATING_CHANGE_MAP.get(str(r.get("ratingChange") if r.get("ratingChange") is not None else ""), ""),
            "publish_date": fmt_date(r.get("publishDate")),
            "url": f"https://data.eastmoney.com/report/zw_industry.jshtml?infocode={info_code}" if info_code else "",
        })
    return items


# ---------------------------------------------------------------------------
# 数据源 5：机构调研明细并按标的聚合 (RPT_ORG_SURVEYNEW)
# ---------------------------------------------------------------------------
def fetch_org_surveys(max_pages: int = 5, page_size: int = 200) -> list[dict[str, Any]]:
    """抓取最新机构调研明细，按股票聚合统计近 30 天调研机构家数与最近调研日期。"""
    grouped: dict[str, dict[str, Any]] = {}
    for page in range(1, max_pages + 1):
        url = "https://datacenter-web.eastmoney.com/api/data/v1/get?" + urllib.parse.urlencode({
            "reportName": "RPT_ORG_SURVEYNEW",
            "columns": "SECUCODE,SECURITY_CODE,SECURITY_NAME_ABBR,NOTICE_DATE,RECEIVE_START_DATE,RECEIVE_OBJECT,RECEIVE_OBJECT_TYPE,RECEIVE_WAY_EXPLAIN",
            "pageSize": page_size,
            "pageNumber": page,
            "sortColumns": "NOTICE_DATE,RECEIVE_START_DATE",
            "sortTypes": "-1,-1",
        })
        payload = http_json(url)
        rows = ((payload.get("result") or {}).get("data")) or []
        if not rows:
            break
        for r in rows:
            code = normalize_a_code(r.get("SECUCODE") or r.get("SECURITY_CODE") or "")
            if not code:
                continue
            g = grouped.setdefault(code, {
                "code": code,
                "name": str(r.get("SECURITY_NAME_ABBR") or "").strip(),
                "latest_date": "",
                "notice_date": "",
                "dates": set(),
                "orgs": [],
                "org_set": set(),
                "way": str(r.get("RECEIVE_WAY_EXPLAIN") or "").strip(),
            })
            rdate = fmt_date(r.get("RECEIVE_START_DATE") or r.get("NOTICE_DATE"))
            ndate = fmt_date(r.get("NOTICE_DATE"))
            if rdate:
                g["dates"].add(rdate)
                if rdate > g["latest_date"]:
                    g["latest_date"] = rdate
            if ndate and ndate > g["notice_date"]:
                g["notice_date"] = ndate
            org_name = str(r.get("RECEIVE_OBJECT") or "").strip()
            if org_name and org_name not in g["org_set"]:
                g["org_set"].add(org_name)
                g["orgs"].append(org_name)
        if len(rows) < page_size:
            break

    result: list[dict[str, Any]] = []
    for g in grouped.values():
        result.append({
            "code": g["code"],
            "name": g["name"],
            "latest_date": g["latest_date"],
            "notice_date": g["notice_date"],
            "org_count": len(g["orgs"]),
            "session_count": len(g["dates"]),
            "sample_orgs": g["orgs"][:8],
            "way": g["way"],
        })
    result.sort(key=lambda x: (x["org_count"], x["latest_date"]), reverse=True)
    return result


# ---------------------------------------------------------------------------
# 数据源 6：公司公告抓取与规则分级引擎 (np-anotice-stock.eastmoney.com)
# ---------------------------------------------------------------------------
ANNOUNCEMENT_RULES = [
    # (类别名, 级别 S/A/B/RISK, 方向 positive/negative, 分值, 正则关键词)
    ("并购重组", "S", "positive", 20, re.compile(r"重大资产重组|发行股份购买资产|控制权变更|实控人变更|实际控制人变更|拟收购.*股权|资产注入|借壳|要约收购")),
    ("大额订单", "S", "positive", 18, re.compile(r"重大合同|中标|中选|定点通知|定点开发|签署.*战略合作|签署.*框架协议|签署.*采购合同|大额订单|重大项目")),
    ("业绩预喜", "S", "positive", 17, re.compile(r"业绩预增|扭亏为盈|业绩快报|盈利.*预增|业绩大幅增长")),
    ("新药/技术突破", "A", "positive", 15, re.compile(r"获批|临床试验批准|药品注册证书|医疗器械注册证|新药|突破性治疗|发明专利|通过一致性评价")),
    ("回购/增持", "A", "positive", 14, re.compile(r"回购股份方案|拟回购|集中竞价.*回购|增持计划|实控人.*增持|控股股东.*增持|高管.*增持|增持股份")),
    ("股权激励", "A", "positive", 13, re.compile(r"股权激励计划|限制性股票激励|员工持股计划")),
    ("定增/扩产", "B", "positive", 9, re.compile(r"向特定对象发行|定增|投资建设|产能扩张|新建.*项目")),
    ("立案/监管预警", "RISK", "negative", -18, re.compile(r"立案告知书|证监会立案|行政处罚|退市风险警示|实施\*ST|ST风险|责令改正|公开谴责")),
    ("减持预警", "RISK", "negative", -12, re.compile(r"减持股份计划|拟减持|预披露.*减持|大股东减持|减持超过")),
    ("业绩变脸/问询", "RISK", "negative", -10, re.compile(r"业绩预亏|首亏|业绩下修|商誉减值|问询函|关注函|监管工作函")),
]

NOISE_ANN_RE = re.compile(r"董事会决议|监事会决议|股东大会.*决议|法律意见书|核查意见|保荐机构|独立董事|召开.*股东大会|章程|担保进展|理财|闲置募集资金|关于.*进展的公告$")


def classify_announcement(title: str) -> dict[str, Any] | None:
    if not title:
        return None
    # 先检查强信号规则
    for category, grade, direction, score, pattern in ANNOUNCEMENT_RULES:
        if pattern.search(title):
            # 过滤纯流程性文件（如“关于减持计划实施进展/完成”或“法律意见书”降权）
            if "法律意见书" in title or "核查意见" in title or "独立财务顾问" in title:
                continue
            if category == "减持预警" and ("实施完毕" in title or "届满" in title or "提前终止" in title):
                continue
            if category == "回购/增持" and ("进展" in title and "方案" not in title and "计划" not in title and "首次" not in title):
                score = max(6, score - 6)
                grade = "B"
            return {
                "category": category,
                "grade": grade,
                "direction": direction,
                "score": score,
            }
    return None


def fetch_announcements(max_pages: int = 6, page_size: int = 80) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    seen_keys: set[str] = set()

    for page in range(1, max_pages + 1):
        url = "https://np-anotice-stock.eastmoney.com/api/security/ann?" + urllib.parse.urlencode({
            "sr": -1,
            "page_size": page_size,
            "page_index": page,
            "ann_type": "A",
            "client_source": "web",
            "f_node": 0,
            "s_node": 0,
        })
        payload = http_json(url)
        rows = ((payload.get("data") or {}).get("list")) or []
        if not rows:
            break
        for r in rows:
            title = str(r.get("title_ch") or r.get("title") or "").strip()
            if not title or NOISE_ANN_RE.search(title):
                continue
            matched = classify_announcement(title)
            if not matched:
                continue
            codes_arr = r.get("codes") or []
            if not codes_arr:
                continue
            first = codes_arr[0]
            code = normalize_a_code(first.get("stock_code") or "")
            if not code:
                continue
            art_code = str(r.get("art_code") or "").strip()
            dedup_key = f"{code}:{matched['category']}:{title[:24]}"
            if dedup_key in seen_keys:
                continue
            seen_keys.add(dedup_key)

            items.append({
                "code": code,
                "name": str(first.get("short_name") or "").strip(),
                "title": title,
                "notice_date": fmt_date(r.get("notice_date") or r.get("display_time")),
                "display_time": str(r.get("display_time") or "")[:16],
                "category": matched["category"],
                "grade": matched["grade"],
                "direction": matched["direction"],
                "score": matched["score"],
                "url": f"https://data.eastmoney.com/notices/detail/{code[2:]}/{art_code}.html" if art_code else "",
            })
        if len(rows) < page_size:
            break
    return items


# ---------------------------------------------------------------------------
# 数据源 7：股东增减持 (RPT_SHARE_HOLDER_INCREASE)
# ---------------------------------------------------------------------------
def fetch_holder_changes(limit: int = 120) -> list[dict[str, Any]]:
    url = "https://datacenter-web.eastmoney.com/api/data/v1/get?" + urllib.parse.urlencode({
        "reportName": "RPT_SHARE_HOLDER_INCREASE",
        "columns": "ALL",
        "pageSize": limit,
        "pageNumber": 1,
        "sortColumns": "NOTICE_DATE,END_DATE",
        "sortTypes": "-1,-1",
    })
    payload = http_json(url)
    rows = ((payload.get("result") or {}).get("data")) or []
    items: list[dict[str, Any]] = []
    for r in rows:
        code = normalize_a_code(r.get("SECURITY_CODE") or r.get("SECUCODE") or "")
        if not code:
            continue
        direction_raw = str(r.get("DIRECTION") or r.get("CHANGE_TYPE") or "").strip()
        chg_num = to_float(r.get("CHANGE_NUM_SYMBOL") if r.get("CHANGE_NUM_SYMBOL") is not None else r.get("CHANGE_NUM"))
        chg_ratio = to_float(r.get("AFTER_CHANGE_RATE") or r.get("FREE_SHARES_RATIO") or r.get("CHANGE_RATIO"), 3)
        if direction_raw:
            is_inc = "增" in direction_raw
        else:
            is_inc = (chg_num or 0) > 0
        items.append({
            "code": code,
            "name": str(r.get("SECURITY_NAME_ABBR") or "").strip(),
            "holder": str(r.get("HOLDER_NAME") or "").strip(),
            "direction": "增持" if is_inc else "减持",
            "change_wan": abs(chg_num) if chg_num is not None else None,
            "change_ratio": abs(chg_ratio) if chg_ratio is not None else None,
            "notice_date": fmt_date(r.get("NOTICE_DATE")),
            "end_date": fmt_date(r.get("END_DATE")),
        })
    return items


# ---------------------------------------------------------------------------
# 数据源 8：未来 30 天限售股解禁排雷 (RPT_LIFT_STAGE)
# ---------------------------------------------------------------------------
def fetch_upcoming_unlocks(today: datetime, days: int = 30, limit: int = 150) -> list[dict[str, Any]]:
    start_str = today.strftime("%Y-%m-%d")
    end_str = (today + timedelta(days=days)).strftime("%Y-%m-%d")
    url = "https://datacenter-web.eastmoney.com/api/data/v1/get?" + urllib.parse.urlencode({
        "reportName": "RPT_LIFT_STAGE",
        "columns": "SECUCODE,SECURITY_CODE,SECURITY_NAME_ABBR,FREE_DATE,LIFT_MARKET_CAP,FREE_RATIO,FREE_SHARES_TYPE,CURRENT_FREE_SHARES",
        "pageSize": limit,
        "pageNumber": 1,
        "sortColumns": "FREE_DATE,LIFT_MARKET_CAP",
        "sortTypes": "1,-1",
        "filter": f"(FREE_DATE>='{start_str}')(FREE_DATE<='{end_str}')",
    })
    payload = http_json(url)
    rows = ((payload.get("result") or {}).get("data")) or []
    items: list[dict[str, Any]] = []
    for r in rows:
        code = normalize_a_code(r.get("SECUCODE") or r.get("SECURITY_CODE") or "")
        if not code:
            continue
        cap_wan = to_float(r.get("LIFT_MARKET_CAP"))  # 东财该字段通常为万元
        cap_yi = round(cap_wan / 1e4, 2) if cap_wan is not None else None
        ratio_raw = to_float(r.get("FREE_RATIO"), 4)
        # FREE_RATIO 为小数（如 0.35 表示 35%）或百分比，做兼容归一化
        ratio_pct = round(ratio_raw * 100.0, 2) if (ratio_raw is not None and ratio_raw <= 1.0) else ratio_raw
        fdate = fmt_date(r.get("FREE_DATE"))
        d_left = days_until(fdate, today)
        # 仅保留有一定冲击力的解禁（比例 >= 2% 或市值 >= 2 亿）
        if (ratio_pct is not None and ratio_pct < 1.5) and (cap_yi is not None and cap_yi < 2.0):
            continue
        items.append({
            "code": code,
            "name": str(r.get("SECURITY_NAME_ABBR") or "").strip(),
            "free_date": fdate,
            "days_left": d_left,
            "cap_yi": cap_yi,
            "ratio_pct": ratio_pct,
            "share_type": str(r.get("FREE_SHARES_TYPE") or "").strip(),
        })
    items.sort(key=lambda x: (x["free_date"], -(x["cap_yi"] or 0)))
    return items


# ---------------------------------------------------------------------------
# 数据源 9：财联社未来投资事件日历
# ---------------------------------------------------------------------------
EVENT_THEME_KEYWORDS = [
    ("AI算力/大模型", re.compile(r"人工智能|AI|大模型|算力|芯片|半导体|GPU|机器人|具身智能|智能终端")),
    ("新能源/电池", re.compile(r"新能源|电池|储能|光伏|风电|氢能|锂电|充电|绿电|复合集流体")),
    ("医药生物", re.compile(r"医药|中医药|创新药|生物|医疗|疫苗|医保|临床")),
    ("汽车/低空", re.compile(r"汽车|智能驾驶|自动驾驶|低空|飞行汽车|无人机|航空|航天")),
    ("消费/内需", re.compile(r"消费|零售|白酒|旅游|文化|影视|老字号|家电|电商")),
    ("材料/制造", re.compile(r"复合材料|新材料|化工|有色|稀土|钢铁|煤炭|高端制造|工业")),
    ("宏观/政策", re.compile(r"央行|美联储|CPI|PPI|PMI|GDP|LPR|社融|利率|降息|财政|经济会议|发改委|工信部|商务部|证监会")),
    ("金融/资本", re.compile(r"资本市场|金融|券商|银行|保险|跨境|数字货币|外汇")),
]


def infer_event_themes(text: str) -> list[str]:
    themes: list[str] = []
    for label, pattern in EVENT_THEME_KEYWORDS:
        if pattern.search(text):
            themes.append(label)
    return themes[:2] if themes else ["综合事件"]


def fetch_cls_calendar(today: datetime) -> list[dict[str, Any]]:
    url = "https://www.cls.cn/api/calendar/web/list?app=CailianpressWeb&flag=0&os=web&sv=8.4.6&type=0"
    payload = http_json(url, headers={"Referer": "https://www.cls.cn/finance"})
    days_list = payload.get("data") or []
    events: list[dict[str, Any]] = []

    for day_obj in days_list:
        cday = fmt_date(day_obj.get("calendar_day"))
        week = str(day_obj.get("week") or "")
        d_left = days_until(cday, today)
        for it in (day_obj.get("items") or []):
            title = str(it.get("title") or "").strip()
            if not title:
                continue
            ev_meta = it.get("event") or it.get("economic") or {}
            star = int(ev_meta.get("star") or 3)
            country = str(ev_meta.get("country") or "中国").strip()
            mark_red = bool(it.get("mark_red"))
            ev_type = "宏观数据" if it.get("economic") else ("休市安排" if it.get("holiday") else "产业/政策事件")
            if ev_type == "休市安排":
                continue
            phase = "已落地" if (d_left is not None and d_left < 0) else (
                "今日兑现" if d_left == 0 else (
                    "临近兑现" if (d_left is not None and d_left <= 3) else "潜伏窗口"
                )
            )
            events.append({
                "id": f"cls_{it.get('id') or len(events)}",
                "date": cday,
                "week": week,
                "days_left": d_left,
                "title": title,
                "type": ev_type,
                "country": country,
                "star": max(1, min(5, star)),
                "mark_red": mark_red or star >= 4,
                "themes": infer_event_themes(title),
                "phase": phase,
                "source": "财联社日历",
            })
    return events


# ---------------------------------------------------------------------------
# 数据源 10：东财 7x24 快讯电报
# ---------------------------------------------------------------------------
def fetch_fast_news(limit: int = 35) -> list[dict[str, Any]]:
    url = "https://np-weblist.eastmoney.com/comm/web/getFastNewsList?" + urllib.parse.urlencode({
        "client": "web",
        "biz": "web_724",
        "fastColumn": "102",
        "sortEnd": "",
        "pageSize": limit,
        "req_trace": str(int(time.time())),
    })
    payload = http_json(url)
    rows = ((payload.get("data") or {}).get("fastNewsList")) or []
    items: list[dict[str, Any]] = []
    for r in rows:
        title = str(r.get("title") or "").strip()
        summary = str(r.get("summary") or "").strip()
        if not title and not summary:
            continue
        is_red = str(r.get("titleColor") or "0") not in ("0", "", "None")
        themes = infer_event_themes(f"{title} {summary}")
        items.append({
            "id": str(r.get("code") or ""),
            "time": str(r.get("showTime") or ""),
            "title": title or summary[:46],
            "summary": summary,
            "is_red": is_red,
            "themes": themes,
        })
    return items


# ---------------------------------------------------------------------------
# 数据源 11：双源铁壁行情补全（东财 push2 优先 + 腾讯财经/东财基础库自动无缝兜底）
# ---------------------------------------------------------------------------
def fetch_gtimg_quotes(codes: list[str]) -> dict[str, dict[str, Any]]:
    """腾讯财经批量行情（极稳不限流）：最新价、今日涨幅、换手、PE-TTM、PB、市值、成交额。"""
    quotes: dict[str, dict[str, Any]] = {}
    batch_size = 60
    for i in range(0, len(codes), batch_size):
        batch = codes[i:i + batch_size]
        q_symbols = ",".join(c.lower() for c in batch)
        url = f"https://qt.gtimg.cn/q={q_symbols}"
        try:
            raw = http_request(url, headers={"Referer": "https://gu.qq.com/"}, timeout=12)
            text = raw.decode("gbk", errors="replace")
            for line in text.splitlines():
                if "~" not in line or "=" not in line:
                    continue
                lhs, rhs = line.split("=", 1)
                sym = lhs.strip().split("_")[-1].upper()
                code = normalize_a_code(sym)
                if not code:
                    continue
                parts = rhs.strip().strip(';').strip('"').split("~")
                if len(parts) < 47:
                    continue
                price = to_float(parts[3])
                pct = to_float(parts[32])
                turnover = to_float(parts[38])
                pe_ttm = to_float(parts[39])
                float_mv = to_float(parts[44])
                total_mv = to_float(parts[45])
                pb = to_float(parts[46])
                amt_wan = to_float(parts[37])
                quotes[code] = {
                    "name": parts[1].strip(),
                    "price": price,
                    "pct": pct,
                    "amount_yi": round(amt_wan / 1e4, 2) if amt_wan is not None else None,
                    "turnover": turnover,
                    "pe_dyn": pe_ttm,
                    "pe_ttm": pe_ttm,
                    "pb": pb,
                    "mv_yi": round(total_mv, 1) if total_mv is not None else None,
                    "float_mv_yi": round(float_mv, 1) if float_mv is not None else None,
                    "industry": "",
                    "pct_5d": None,
                    "pct_20d": None,
                    "pct_60d": None,
                    "pct_ytd": None,
                }
        except Exception as exc:
            print(f"[WARN] gtimg batch failed ({i}): {exc}", file=sys.stderr)
    return quotes


def fetch_em_industries_batch(codes: list[str]) -> dict[str, str]:
    """东财数据中心批量补全行业分类 (RPT_F10_BASIC_ORGINFO)，不受 push2 限流影响。"""
    ind_map: dict[str, str] = {}
    batch_size = 75
    for i in range(0, len(codes), batch_size):
        batch = codes[i:i + batch_size]
        secucodes = ",".join(f'"{c[2:]}.{c[:2]}"' for c in batch)
        url = "https://datacenter-web.eastmoney.com/api/data/v1/get?" + urllib.parse.urlencode({
            "reportName": "RPT_F10_BASIC_ORGINFO",
            "columns": "SECUCODE,EM2016",
            "pageSize": batch_size,
            "pageNumber": 1,
            "filter": f"(SECUCODE in ({secucodes}))",
        })
        try:
            payload = http_json(url, timeout=12)
            rows = ((payload.get("result") or {}).get("data")) or []
            for r in rows:
                code = normalize_a_code(r.get("SECUCODE") or "")
                em2016 = str(r.get("EM2016") or "").strip()
                if code and em2016:
                    segs = [s.strip() for s in em2016.split("-") if s.strip()]
                    ind_map[code] = segs[1] if len(segs) >= 2 else segs[0]
        except Exception:
            pass
    return ind_map


def fetch_gtimg_kline_pct(code: str) -> tuple[str, float | None, float | None]:
    """通过腾讯日K线计算 5 日 / 20 日涨跌幅。"""
    sym = code.lower()
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={sym},day,,,22,qfq"
    try:
        payload = http_json(url, headers={"Referer": "https://gu.qq.com/"}, timeout=8)
        node = ((payload.get("data") or {}).get(sym)) or {}
        bars = node.get("qfqday") or node.get("day") or []
        if len(bars) >= 2:
            last_c = to_float(bars[-1][2])
            if last_c is None or last_c <= 0:
                return code, None, None
            c5 = to_float(bars[-6][2]) if len(bars) >= 6 else to_float(bars[0][2])
            c20 = to_float(bars[-21][2]) if len(bars) >= 21 else to_float(bars[0][2])
            p5 = round((last_c - c5) / c5 * 100.0, 2) if (c5 and c5 > 0) else None
            p20 = round((last_c - c20) / c20 * 100.0, 2) if (c20 and c20 > 0) else None
            return code, p5, p20
    except Exception:
        pass
    return code, None, None


def fetch_em_quotes(codes: list[str]) -> dict[str, dict[str, Any]]:
    quotes: dict[str, dict[str, Any]] = {}
    unique_codes = list(dict.fromkeys(codes))
    if not unique_codes:
        return quotes

    # 1) 优先尝试东财 push2（首批探测失败立即切换，不浪费时间）
    batch_size = 45
    quote_headers = {"Referer": "https://quote.eastmoney.com/", "Connection": "close"}
    push2_ok = True

    for i in range(0, len(unique_codes), batch_size):
        batch = unique_codes[i:i + batch_size]
        secids = ",".join(code_to_secid(c) for c in batch)
        url = "https://push2.eastmoney.com/api/qt/ulist.np/get?" + urllib.parse.urlencode({
            "fltt": 2,
            "invt": 2,
            "fields": "f2,f3,f6,f8,f9,f12,f13,f14,f20,f21,f23,f24,f25,f100,f109,f110,f115",
            "secids": secids,
        })
        try:
            payload = http_json(url, headers=quote_headers, timeout=10)
            diff = ((payload.get("data") or {}).get("diff")) or []
            for row in diff:
                digits = str(row.get("f12") or "").strip()
                if not digits:
                    continue
                mkt = row.get("f13")
                prefix = "SH" if mkt == 1 else ("BJ" if digits.startswith(("43", "83", "87", "88", "92")) else "SZ")
                code = normalize_a_code(f"{prefix}{digits}")
                if not code:
                    continue
                mv = to_float(row.get("f20"))
                fmv = to_float(row.get("f21"))
                amt = to_float(row.get("f6"))
                quotes[code] = {
                    "name": str(row.get("f14") or "").strip(),
                    "price": to_float(row.get("f2")),
                    "pct": to_float(row.get("f3")),
                    "amount_yi": round(amt / 1e8, 2) if amt is not None else None,
                    "turnover": to_float(row.get("f8")),
                    "pe_dyn": to_float(row.get("f9")),
                    "pe_ttm": to_float(row.get("f115")),
                    "pb": to_float(row.get("f23")),
                    "mv_yi": round(mv / 1e8, 1) if mv is not None else None,
                    "float_mv_yi": round(fmv / 1e8, 1) if fmv is not None else None,
                    "industry": str(row.get("f100") or "").strip(),
                    "pct_5d": to_float(row.get("f109")),
                    "pct_20d": to_float(row.get("f110")),
                    "pct_60d": to_float(row.get("f24")),
                    "pct_ytd": to_float(row.get("f25")),
                }
            time.sleep(0.08)
        except Exception as exc:
            print(f"[INFO] 东财 push2 限流 ({exc})，自动切换腾讯行情 + 东财行业库双源补全")
            push2_ok = False
            break

    # 2) 若 push2 未全量成功，用腾讯批量行情 + 东财行业 + 腾讯并发日K线完美补全
    missing = [c for c in unique_codes if c not in quotes]
    if not push2_ok or missing:
        gt_quotes = fetch_gtimg_quotes(missing if missing else unique_codes)
        for c, q in gt_quotes.items():
            quotes.setdefault(c, q)

        need_ind = [c for c in unique_codes if not (quotes.get(c) or {}).get("industry")]
        if need_ind:
            ind_map = fetch_em_industries_batch(need_ind)
            for c, ind in ind_map.items():
                if c in quotes and ind:
                    quotes[c]["industry"] = ind

        # 并发补全全部缺失的 5日 / 20日涨跌幅（16 线程并发，约 3~5 秒全覆盖）
        need_kline = [c for c in unique_codes if c in quotes and quotes[c].get("pct_20d") is None]
        if need_kline:
            with ThreadPoolExecutor(max_workers=16) as ex:
                futs = [ex.submit(fetch_gtimg_kline_pct, c) for c in need_kline]
                for fut in as_completed(futs):
                    code, p5, p20 = fut.result()
                    if code in quotes:
                        quotes[code]["pct_5d"] = p5
                        quotes[code]["pct_20d"] = p20

    print(f"[OK] 批量行情与20日定价补全: {len(quotes)}/{len(unique_codes)} 只")
    return quotes


# ---------------------------------------------------------------------------
# 核心引擎：融合「基本面预期 + 信息面催化」并计算预期差象限
# ---------------------------------------------------------------------------
def build_expectation_model(
    today: datetime,
    forecasts: list[dict[str, Any]],
    expresses: list[dict[str, Any]],
    stock_reports: list[dict[str, Any]],
    org_surveys: list[dict[str, Any]],
    announcements: list[dict[str, Any]],
    holder_changes: list[dict[str, Any]],
    unlocks: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """返回 (标的预期池列表, 行业景气聚合列表)。"""

    pool: dict[str, dict[str, Any]] = {}

    def ensure_stock(code: str, name: str = "", industry: str = "") -> dict[str, Any]:
        st = pool.get(code)
        if not st:
            st = {
                "code": code,
                "name": name,
                "industry": industry,
                "earnings": None,
                "reports": [],
                "survey": None,
                "announcements": [],
                "holder_changes": [],
                "unlock": None,
            }
            pool[code] = st
        else:
            if name and not st["name"]:
                st["name"] = name
            if industry and not st["industry"]:
                st["industry"] = industry
        return st

    # 1) 注入业绩预告（优先近 90 天内）
    for item in forecasts:
        age = days_ago(item["notice_date"], today)
        if age is not None and age > 120:
            continue
        st = ensure_stock(item["code"], item["name"])
        if st["earnings"] is None:
            st["earnings"] = item

    # 2) 注入业绩快报（如果比预告更新或尚无预告）
    for item in expresses:
        age = days_ago(item["notice_date"], today)
        if age is not None and age > 120:
            continue
        st = ensure_stock(item["code"], item["name"])
        if st["earnings"] is None or (item["notice_date"] > st["earnings"]["notice_date"]):
            st["earnings"] = item

    # 3) 注入近 21 天个股研报
    for rep in stock_reports:
        st = ensure_stock(rep["code"], rep["name"], rep["industry"])
        st["reports"].append(rep)

    # 4) 注入机构调研（仅保留调研机构 >= 2 家或近期调研）
    for sv in org_surveys:
        if sv["org_count"] < 2:
            continue
        st = ensure_stock(sv["code"], sv["name"])
        st["survey"] = sv

    # 5) 注入分类后的重要公告
    for ann in announcements:
        st = ensure_stock(ann["code"], ann["name"])
        st["announcements"].append(ann)

    # 6) 注入股东增减持（近 30 天内显著变动）
    for hc in holder_changes:
        age = days_ago(hc["notice_date"], today)
        if age is not None and age > 35:
            continue
        # 仅保留增持，或已经出现在池中的减持排雷，或高比例减持
        if hc["direction"] == "增持" or (hc["change_ratio"] or 0) >= 0.5 or hc["code"] in pool:
            st = ensure_stock(hc["code"], hc["name"])
            st["holder_changes"].append(hc)

    # 7) 注入未来 30 天解禁（给已在池中的标的挂载排雷，同时保留重磅解禁股入池供排雷）
    for ul in unlocks:
        if ul["code"] in pool or (ul["ratio_pct"] or 0) >= 15 or (ul["cap_yi"] or 0) >= 20:
            st = ensure_stock(ul["code"], ul["name"])
            if st["unlock"] is None or (ul["free_date"] < st["unlock"]["free_date"]):
                st["unlock"] = ul

    # 批量补齐实时行情、20日涨幅、PE、PB、市值与行业
    quotes = fetch_em_quotes(list(pool.keys()))

    stocks_out: list[dict[str, Any]] = []
    industry_agg: dict[str, dict[str, Any]] = defaultdict(lambda: {
        "industry": "",
        "stock_count": 0,
        "gold_count": 0,
        "positive_earnings": 0,
        "report_count": 0,
        "survey_orgs": 0,
        "pos_ann_count": 0,
        "score_sum": 0.0,
        "pct20_vals": [],
        "pct_vals": [],
        "leaders": [],
    })

    for code, st in pool.items():
        q = quotes.get(code) or {}
        name = q.get("name") or st["name"] or code
        # 过滤退市整理/无行情停牌过久标的
        if not name or "退" in name:
            continue
        industry = q.get("industry") or st["industry"] or "其他"
        price = q.get("price")
        pct = q.get("pct")
        pct_5d = q.get("pct_5d")
        pct_20d = q.get("pct_20d")
        pct_60d = q.get("pct_60d")
        pe_ttm = q.get("pe_ttm") or q.get("pe_dyn")
        pb = q.get("pb")
        mv_yi = q.get("mv_yi")
        turnover = q.get("turnover")

        # ---------------- 基本面预期分 (0 ~ 55) ----------------
        fund_score = 0.0
        fund_tags: list[str] = []
        risk_tags: list[str] = []
        risk_penalty = 0.0

        if "ST" in name.upper():
            risk_penalty += 16
            risk_tags.append("ST风险警示")

        ea = st["earnings"]
        if ea:
            ptype = ea["predict_type"]
            amp = ea.get("amp_mid")
            if ptype == "扭亏":
                fund_score += 32
                fund_tags.append("业绩扭亏")
            elif ea["direction"] == "positive":
                if amp is not None and amp >= 100:
                    fund_score += 36
                    fund_tags.append(f"{ptype} +{round(amp)}%")
                elif amp is not None and amp >= 50:
                    fund_score += 29
                    fund_tags.append(f"{ptype} +{round(amp)}%")
                elif amp is not None and amp >= 20:
                    fund_score += 22
                    fund_tags.append(f"{ptype} +{round(amp)}%")
                else:
                    fund_score += 15
                    fund_tags.append(ptype)
            elif ea["direction"] == "negative":
                risk_penalty += 18
                risk_tags.append(f"{ptype}" + (f" {round(amp)}%" if amp is not None else ""))

        reps = st["reports"]
        first_cov = sum(1 for r in reps if r["rating_change"] == "首次覆盖")
        upgrade_cov = sum(1 for r in reps if r["rating_change"] == "上调")
        buy_cov = sum(1 for r in reps if r["rating"] in ("买入", "增持", "强推", "强烈推荐"))
        rep_score = 0.0
        if upgrade_cov > 0:
            rep_score += min(28, upgrade_cov * 18)
            fund_tags.append(f"评级上调×{upgrade_cov}")
        if first_cov > 0:
            rep_score += min(24, first_cov * 15)
            fund_tags.append(f"首次覆盖×{first_cov}")
        if buy_cov > 0:
            rep_score += min(18, buy_cov * 6.5)
            if not first_cov and not upgrade_cov:
                fund_tags.append(f"研报看好×{buy_cov}")

        # 计算券商一致预期次年 EPS 增速 & 前瞻 PE
        eps_growths = [r["eps_growth"] for r in reps if r["eps_growth"] is not None and -80 <= r["eps_growth"] <= 400]
        fwd_pes = [r["pe_next"] for r in reps if r["pe_next"] is not None and 0 < r["pe_next"] < 300]
        avg_eps_growth = round(sum(eps_growths) / len(eps_growths), 1) if eps_growths else None
        avg_fwd_pe = round(sum(fwd_pes) / len(fwd_pes), 1) if fwd_pes else None
        if avg_eps_growth is not None and avg_eps_growth >= 25:
            rep_score += 7
            fund_tags.append(f"预期EPS+{round(avg_eps_growth)}%")

        fund_score += min(32.0, rep_score)

        # 估值安全垫体检
        val_label = "估值待定"
        eff_pe = avg_fwd_pe if avg_fwd_pe is not None else pe_ttm
        if eff_pe is not None:
            if eff_pe < 0:
                val_label = "亏损"
                if not (ea and ea["predict_type"] == "扭亏"):
                    fund_score -= 4
            elif eff_pe <= 22:
                val_label = "低估安全垫"
                fund_score += 8
            elif eff_pe <= 38:
                val_label = "估值合理"
                fund_score += 4
            elif eff_pe <= 75:
                val_label = "成长溢价"
            else:
                val_label = "高估谨慎"
                fund_score -= 4
        fund_score = round(max(0.0, min(55.0, fund_score)), 1)

        # ---------------- 信息面催化分 (0 ~ 55) ----------------
        cat_score = 0.0
        cat_tags: list[str] = []

        pos_anns = [a for a in st["announcements"] if a["direction"] == "positive"]
        neg_anns = [a for a in st["announcements"] if a["direction"] == "negative"]
        if pos_anns:
            best_ann_score = max(a["score"] for a in pos_anns)
            # 将单条公告分值放大映射至 0~38 区间，使 S/A 级硬公告具备独立高预期
            cat_score += min(38.0, best_ann_score * 1.85 + max(0, len(pos_anns) - 1) * 4)
            for a in pos_anns[:2]:
                tag = f"[{a['grade']}] {a['category']}"
                if tag not in cat_tags:
                    cat_tags.append(tag)
        if neg_anns:
            for a in neg_anns:
                risk_penalty += abs(a["score"]) * 1.15
                if a["category"] not in risk_tags:
                    risk_tags.append(a["category"])

        sv = st["survey"]
        if sv:
            oc = sv["org_count"]
            if oc >= 50:
                cat_score += 34
            elif oc >= 20:
                cat_score += 27
            elif oc >= 8:
                cat_score += 20
            elif oc >= 3:
                cat_score += 12
            else:
                cat_score += 6
            if sv["session_count"] >= 2:
                cat_score += 4
            cat_tags.append(f"机构调研{oc}家")

        inc_list = [h for h in st["holder_changes"] if h["direction"] == "增持"]
        dec_list = [h for h in st["holder_changes"] if h["direction"] == "减持"]
        if inc_list:
            cat_score += min(22.0, 14.0 + len(inc_list) * 3.0)
            cat_tags.append("股东增持")
        if dec_list:
            max_dec = max((h["change_ratio"] or 0) for h in dec_list)
            if max_dec >= 0.5 or len(dec_list) >= 2:
                risk_penalty += 10
                risk_tags.append("股东减持")

        ul = st["unlock"]
        if ul:
            r_pct = ul.get("ratio_pct") or 0
            c_yi = ul.get("cap_yi") or 0
            if r_pct >= 10 or c_yi >= 10:
                risk_penalty += 16
                risk_tags.append(f"解禁{ul['days_left']}天后({round(r_pct,1)}%)")
            elif r_pct >= 3 or c_yi >= 3:
                risk_penalty += 8
                risk_tags.append(f"近期解禁({ul['days_left']}天)")

        cat_score = round(max(0.0, min(55.0, cat_score)), 1)

        # ---------------- 双引擎共振 & 综合预期分 ----------------
        has_fund = fund_score >= 16
        has_cat = cat_score >= 16
        dual_engine = has_fund and has_cat
        resonance_bonus = 12.0 if dual_engine else 0.0
        raw_total = fund_score + cat_score + resonance_bonus - risk_penalty * 0.85
        expectation_score = round(max(0.0, min(100.0, raw_total)), 1)

        # 过滤掉纯低分噪声（无正预期且无显著排雷）
        if expectation_score < 16 and not risk_tags:
            continue

        # ---------------- 预期差象限判定 ----------------
        has_high_risk = risk_penalty >= 14 or len(risk_tags) >= 2
        pricing_20d = pct_20d if pct_20d is not None else (pct if pct is not None else 0.0)
        if has_high_risk and expectation_score < 48:
            quadrant = "risk_watch"
            quadrant_label = "排雷警示"
        elif expectation_score >= 36 and not has_high_risk and pricing_20d <= 12.0:
            quadrant = "gold_gap"
            quadrant_label = "黄金预期差"
        elif expectation_score >= 36 and not has_high_risk and pricing_20d > 12.0:
            quadrant = "main_resonance"
            quadrant_label = "主升共振"
        elif has_high_risk:
            quadrant = "risk_watch"
            quadrant_label = "分歧/有雷"
        else:
            quadrant = "sprouting"
            quadrant_label = "预期萌芽"

        # 提炼核心一句话逻辑（纯规则生成，无 AI 幻觉）
        thesis_parts: list[str] = []
        if ea and ea["direction"] == "positive":
            thesis_parts.append(f"{ea['predict_type']}" + (f"({round(ea['amp_mid'])}%)" if ea.get("amp_mid") is not None else ""))
        if upgrade_cov or first_cov:
            rc_txt = []
            if upgrade_cov:
                rc_txt.append(f"{upgrade_cov}家上调评级")
            if first_cov:
                rc_txt.append(f"{first_cov}家首次覆盖")
            thesis_parts.append("券商" + "/".join(rc_txt))
        elif buy_cov >= 2:
            thesis_parts.append(f"近3周{buy_cov}篇研报看好")
        if pos_anns:
            thesis_parts.append(f"公告:{pos_anns[0]['category']}")
        if sv and sv["org_count"] >= 5:
            thesis_parts.append(f"{sv['org_count']}家机构密集调研")
        if inc_list:
            thesis_parts.append("产业资本增持")
        if not thesis_parts and risk_tags:
            thesis_parts.append("风险提示:" + "、".join(risk_tags[:2]))
        core_thesis = " + ".join(thesis_parts[:3]) if thesis_parts else "基本面/信息面异动观察"

        # 最新催化日期
        dates_cand = [
            ea["notice_date"] if ea else "",
            reps[0]["publish_date"] if reps else "",
            sv["latest_date"] if sv else "",
            st["announcements"][0]["notice_date"] if st["announcements"] else "",
            inc_list[0]["notice_date"] if inc_list else "",
        ]
        latest_signal_date = max((d for d in dates_cand if d), default=today.strftime("%Y-%m-%d"))

        stock_record = {
            "code": code,
            "secid": code_to_secid(code),
            "name": name,
            "industry": industry,
            "price": price,
            "pct": pct,
            "pct_5d": pct_5d,
            "pct_20d": pct_20d,
            "pct_60d": pct_60d,
            "turnover": turnover,
            "pe_ttm": pe_ttm,
            "fwd_pe": avg_fwd_pe,
            "pb": pb,
            "mv_yi": mv_yi,
            "val_label": val_label,
            "expectation_score": expectation_score,
            "fundamental_score": fund_score,
            "catalyst_score": cat_score,
            "dual_engine": dual_engine,
            "quadrant": quadrant,
            "quadrant_label": quadrant_label,
            "core_thesis": core_thesis,
            "latest_date": latest_signal_date,
            "fund_tags": fund_tags[:4],
            "cat_tags": cat_tags[:4],
            "risk_tags": risk_tags[:3],
            "has_risk": bool(risk_tags),
            "signals": {
                "earnings": ea,
                "report_count": len(reps),
                "first_coverage": first_cov,
                "rating_upgrade": upgrade_cov,
                "avg_eps_growth": avg_eps_growth,
                "reports": reps[:5],
                "survey": sv,
                "announcements": st["announcements"][:5],
                "holder_changes": st["holder_changes"][:3],
                "unlock": ul,
            },
        }
        stocks_out.append(stock_record)

        # 行业聚合（仅统计非纯排雷标的）
        if industry and industry != "其他" and expectation_score >= 16:
            agg = industry_agg[industry]
            agg["industry"] = industry
            agg["stock_count"] += 1
            if quadrant == "gold_gap":
                agg["gold_count"] += 1
            if ea and ea["direction"] == "positive":
                agg["positive_earnings"] += 1
            agg["report_count"] += len(reps)
            agg["survey_orgs"] += sv["org_count"] if sv else 0
            agg["pos_ann_count"] += len(pos_anns)
            agg["score_sum"] += expectation_score
            if pct_20d is not None:
                agg["pct20_vals"].append(pct_20d)
            if pct is not None:
                agg["pct_vals"].append(pct)
            agg["leaders"].append({
                "code": code,
                "name": name,
                "score": expectation_score,
                "quadrant": quadrant,
                "pct_20d": pct_20d,
            })

    # 按综合预期分降序、双引擎优先排序
    stocks_out.sort(
        key=lambda x: (
            1 if x["quadrant"] == "gold_gap" else (0.5 if x["quadrant"] == "main_resonance" else 0),
            x["expectation_score"],
            1 if x["dual_engine"] else 0,
        ),
        reverse=True,
    )
    for idx, s in enumerate(stocks_out, start=1):
        s["rank"] = idx

    # 行业预期热力榜
    industries_out: list[dict[str, Any]] = []
    for ind, agg in industry_agg.items():
        if agg["stock_count"] < 2:
            continue
        avg_score = round(agg["score_sum"] / agg["stock_count"], 1)
        avg_pct20 = round(sum(agg["pct20_vals"]) / len(agg["pct20_vals"]), 2) if agg["pct20_vals"] else None
        avg_pct = round(sum(agg["pct_vals"]) / len(agg["pct_vals"]), 2) if agg["pct_vals"] else None
        # 行业热度综合分：标的广度 + 平均预期分 + 调研与研报密度
        heat_score = round(
            min(
                100.0,
                avg_score * 0.55
                + min(25.0, agg["stock_count"] * 2.4)
                + min(12.0, agg["survey_orgs"] * 0.15)
                + min(8.0, agg["report_count"] * 0.8),
            ),
            1,
        )
        agg["leaders"].sort(key=lambda x: x["score"], reverse=True)
        industries_out.append({
            "industry": ind,
            "heat_score": heat_score,
            "avg_score": avg_score,
            "stock_count": agg["stock_count"],
            "gold_count": agg["gold_count"],
            "positive_earnings": agg["positive_earnings"],
            "report_count": agg["report_count"],
            "survey_orgs": agg["survey_orgs"],
            "pos_ann_count": agg["pos_ann_count"],
            "avg_pct": avg_pct,
            "avg_pct_20d": avg_pct20,
            "leaders": agg["leaders"][:5],
        })
    industries_out.sort(key=lambda x: (x["heat_score"], x["stock_count"]), reverse=True)

    return stocks_out[:320], industries_out[:36]


# ---------------------------------------------------------------------------
# 主流程：带容错降级机制（任一源失败自动沿用上次快照）
# ---------------------------------------------------------------------------
def load_previous_snapshot(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def safe_fetch(label: str, fn, fallback: Any, status_log: list[dict[str, Any]]) -> Any:
    t0 = time.time()
    try:
        data = fn()
        cnt = len(data) if isinstance(data, list) else 0
        status_log.append({
            "name": label,
            "ok": True,
            "count": cnt,
            "ms": int((time.time() - t0) * 1000),
            "note": "实时采集成功",
        })
        print(f"[OK] {label}: {cnt} 条 ({int((time.time() - t0)*1000)}ms)")
        return data
    except Exception as exc:
        cnt = len(fallback) if isinstance(fallback, list) else 0
        status_log.append({
            "name": label,
            "ok": False,
            "count": cnt,
            "ms": int((time.time() - t0) * 1000),
            "note": f"沿用缓存 ({str(exc)[:60]})",
        })
        print(f"[WARN] {label} 采集失败，沿用缓存({cnt}条): {exc}", file=sys.stderr)
        return fallback


def main() -> int:
    parser = argparse.ArgumentParser(description="A股预期差研判看板数据采集脚本")
    parser.add_argument("--out", default="data.json", help="输出 JSON 路径")
    parser.add_argument("--fallback-js", default="data-fallback.js", help="本地兜底 JS 路径")
    args = parser.parse_args()

    out_path = Path(args.out)
    fallback_path = Path(args.fallback_js)
    prev = load_previous_snapshot(out_path)
    today = now_bj()
    source_status: list[dict[str, Any]] = []

    prev_earnings = prev.get("earnings_feed") or []
    forecasts = safe_fetch(
        "业绩预告",
        lambda: fetch_earnings_forecasts(180),
        [e for e in prev_earnings if e.get("source_kind") == "业绩预告"],
        source_status,
    )
    expresses = safe_fetch(
        "业绩快报",
        lambda: fetch_earnings_express(80),
        [e for e in prev_earnings if e.get("source_kind") == "业绩快报"],
        source_status,
    )
    stock_reports = safe_fetch(
        "券商个股研报",
        lambda: fetch_stock_reports(today, days=21, max_pages=3),
        prev.get("stock_reports") or [],
        source_status,
    )
    industry_reports = safe_fetch(
        "券商行业研报",
        lambda: fetch_industry_reports(today, days=14, limit=45),
        prev.get("industry_reports") or [],
        source_status,
    )
    org_surveys = safe_fetch(
        "机构调研统计",
        lambda: fetch_org_surveys(max_pages=5, page_size=200),
        prev.get("org_surveys") or [],
        source_status,
    )
    announcements = safe_fetch(
        "重大公告分级",
        lambda: fetch_announcements(max_pages=6, page_size=80),
        prev.get("announcements") or [],
        source_status,
    )
    holder_changes = safe_fetch(
        "股东增减持",
        lambda: fetch_holder_changes(120),
        prev.get("holder_changes") or [],
        source_status,
    )
    unlocks = safe_fetch(
        "未来30日解禁排雷",
        lambda: fetch_upcoming_unlocks(today, days=30, limit=150),
        prev.get("unlocks") or [],
        source_status,
    )
    calendar_events = safe_fetch(
        "财联社事件日历",
        lambda: fetch_cls_calendar(today),
        prev.get("calendar_events") or [],
        source_status,
    )
    fast_news = safe_fetch(
        "东财7x24电报",
        lambda: fetch_fast_news(35),
        prev.get("fast_news") or [],
        source_status,
    )

    stocks, industries = build_expectation_model(
        today=today,
        forecasts=forecasts,
        expresses=expresses,
        stock_reports=stock_reports,
        org_surveys=org_surveys,
        announcements=announcements,
        holder_changes=holder_changes,
        unlocks=unlocks,
    )

    # 合并业绩预告 + 快报列表供「基本面预期」独立视图浏览
    earnings_feed = sorted(
        forecasts + expresses,
        key=lambda x: (x.get("notice_date") or "", x.get("amp_mid") or -9999),
        reverse=True,
    )[:180]

    # 统计顶部 KPI
    gold_cnt = sum(1 for s in stocks if s["quadrant"] == "gold_gap")
    resonance_cnt = sum(1 for s in stocks if s["quadrant"] == "main_resonance")
    dual_cnt = sum(1 for s in stocks if s["dual_engine"])
    pos_earnings_cnt = sum(1 for e in earnings_feed if e.get("direction") == "positive")
    upgrade_or_first_cnt = sum(1 for r in stock_reports if r.get("rating_change") in ("首次覆盖", "上调"))
    pos_ann_cnt = sum(1 for a in announcements if a.get("direction") == "positive")
    risk_cnt = sum(1 for s in stocks if s["has_risk"])
    near_events_cnt = sum(
        1 for ev in calendar_events
        if ev.get("days_left") is not None and 0 <= ev["days_left"] <= 7
    )
    ok_sources = sum(1 for st in source_status if st["ok"])

    payload = {
        "meta": {
            "generated_at": today.strftime("%Y-%m-%d %H:%M:%S"),
            "generated_date": today.strftime("%Y-%m-%d"),
            "timezone": "Asia/Shanghai",
            "sources_ok": ok_sources,
            "sources_total": len(source_status),
            "stock_count": len(stocks),
            "note": f"{ok_sources}/{len(source_status)} 数据源正常 · 基本面与信息面双引擎均衡模型",
            "source_status": source_status,
        },
        "kpi": {
            "total_stocks": len(stocks),
            "gold_gap": gold_cnt,
            "main_resonance": resonance_cnt,
            "dual_engine": dual_cnt,
            "pos_earnings": pos_earnings_cnt,
            "report_highlights": upgrade_or_first_cnt,
            "pos_announcements": pos_ann_cnt,
            "survey_stocks": len(org_surveys),
            "near_events": near_events_cnt,
            "risk_warnings": risk_cnt,
        },
        "stocks": stocks,
        "industries": industries,
        "earnings_feed": earnings_feed,
        "stock_reports": stock_reports[:180],
        "industry_reports": industry_reports[:45],
        "org_surveys": org_surveys[:120],
        "announcements": announcements[:160],
        "holder_changes": holder_changes[:100],
        "unlocks": unlocks[:100],
        "calendar_events": calendar_events[:80],
        "fast_news": fast_news[:35],
    }

    json_text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    out_path.write_text(json_text, encoding="utf-8")
    fallback_path.write_text(
        f"/* 自动生成：本地直接双击 index.html 时的兜底数据 */\nwindow.__EXPECTATION_FALLBACK__ = {json_text};\n",
        encoding="utf-8",
    )

    print(
        f"\n[DONE] 生成 {out_path} ({len(json_text)/1024:.1f} KB) | "
        f"标的={len(stocks)} 黄金预期差={gold_cnt} 主升共振={resonance_cnt} "
        f"双引擎={dual_cnt} 行业={len(industries)} 日历事件={len(calendar_events)}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
