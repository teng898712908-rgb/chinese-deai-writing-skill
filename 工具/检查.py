#!/usr/bin/env python3
"""检查 UTF-8 中文草稿中的表述模式。"""
import argparse
import json
import re
from collections import Counter
from pathlib import Path

RULE_FILE = Path(__file__).resolve().parents[1] / "规则" / "规则数据.js"
RULE_PREFIX = "globalThis.DEAI_DATA = "
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
QUOTE_LINE = re.compile(r"^[ \t]*>")
MARKDOWN_START = re.compile(r"^[ \t]*(?:#{1,6}[ \t]+|[-+*][ \t]+|[0-9]+[.)][ \t]+)?")
PROTECTED = re.compile(
    r"(`+)[^`]+\1(?!`)|“[^”]*”|「[^」]*」|『[^』]*』|"
    r"\]\([^)]*\)|https?://[^\s<>，。！？；、）”」』]+"
)
SENTENCE_END = re.compile(r"[。！？!?；;…]+|[.]+(?=[ \t]|$)")
HAS_WORD = re.compile(r"[^\W_]")
CLAUSE_END = re.compile(r"[，,、：:]+")
HEADING = re.compile(r"^ {0,3}#{1,6}[ 	]+")
MAX_SENTENCE_POINTS = 8
MAX_PARAGRAPH_POINTS = 8


def load_data():
    content = RULE_FILE.read_text(encoding="utf-8").strip()
    if not content.startswith(RULE_PREFIX) or not content.endswith(";"):
        raise ValueError("规则文件格式错误")
    return json.loads(content[len(RULE_PREFIX):-1])


def sentences(text):
    """保留原文坐标，并为结构检测划出正文段落。"""
    fence = None
    paragraph = 0
    new_paragraph = True
    text = text.removeprefix("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    for line_number, line in enumerate(text.split("\n"), 1):
        marker = FENCE.match(line)
        if fence:
            if marker and marker[1].startswith(fence) and not marker[2].strip():
                fence = None
            continue
        if marker:
            fence = marker[1]
            new_paragraph = True
            continue
        if not line.strip() or QUOTE_LINE.match(line):
            new_paragraph = True
            continue
        heading = bool(HEADING.match(line))
        if new_paragraph or heading:
            paragraph += 1
        new_paragraph = heading

        visible = PROTECTED.sub(lambda match: "\x00" * len(match[0]), line)
        cursor = MARKDOWN_START.match(visible).end()
        sentence_number = 0
        ends = [match.end() for match in SENTENCE_END.finditer(visible, cursor)]
        for end in [*ends, len(line)]:
            fragment = visible[cursor:end]
            scan = fragment.lstrip(" \t\x00")
            if HAS_WORD.search(scan):
                start = cursor + len(fragment) - len(scan)
                sentence_number += 1
                yield {
                    "line": line_number, "sentence": sentence_number, "column": start + 1,
                    "text": line[start:end], "scan": scan, "paragraph": paragraph,
                    "heading": heading, "hits": [],
                }
            cursor = end


def compile_rules(rules):
    lexical = []
    structural = []
    for rule in rules:
        if "variants" not in rule:
            lexical.append((rule, re.compile(rule["regex"])))
            continue
        variants = []
        for variant in rule["variants"]:
            patterns = [re.compile(pattern) for pattern in variant["patterns"]]
            variants.append({**variant, "patterns": patterns * variant.get("repeat", 1)})
        structural.append((rule, variants))
    return lexical, structural


def append_hit(record, rule, start, end):
    offset = record["column"]
    record["hits"].append({
        "id": rule["id"],
        "label": rule["label"],
        "category": rule["category"],
        "column": offset + start,
        "endColumn": offset + end - 1,
        "text": record["text"][start:end],
        "why": rule["why"],
        "example": rule["example"],
        "weight": rule["weight"],
    })


def lexical_matches(records, rules):
    points = 0
    for record in records:
        candidates = [
            (match.start(), match.end(), rule)
            for rule, pattern in rules
            for match in pattern.finditer(record["scan"])
        ]
        candidates.sort(key=lambda item: (item[0], -item[1], -item[2]["weight"], item[2]["id"]))
        taken_until = 0
        for start, end, rule in candidates:
            if start < taken_until or start == end:
                continue
            append_hit(record, rule, start, end)
            taken_until = end
        points += min(MAX_SENTENCE_POINTS, sum(hit["weight"] for hit in record["hits"]))
    return points


def structural_units(records):
    """单位保留所属句子、在句内的偏移和已屏蔽保护区的文字。"""
    units = {"clause": [], "opening": [], "ending": [], "paragraphStarts": []}
    paragraphs = {}
    for record in records:
        if record["heading"]:
            continue
        sentence = (record, 0, record["scan"])
        paragraphs.setdefault(record["paragraph"], []).append(sentence)
        scan = record["scan"]
        cursor = 0
        spans = list(CLAUSE_END.finditer(scan))
        for end, next_start in [*((match.start(), match.end()) for match in spans),
                                (len(scan), len(scan))]:
            fragment = scan[cursor:end].lstrip(" \t\x00")
            if HAS_WORD.search(fragment):
                units["clause"].append((record, end - len(fragment), fragment))
            cursor = next_start
    for index, paragraph in enumerate(paragraphs.values()):
        units["paragraphStarts"].append(paragraph[0])
        if index == 0:
            units["opening"].append(paragraph[0])
        if index > 0 or len(paragraph) > 1:
            units["ending"].append(paragraph[-1])
    return units


def sequence_matches(units, variant):
    patterns = variant["patterns"]
    gap = variant.get("gap", 0)
    for first_index, unit in enumerate(units):
        first = patterns[0].search(unit[2])
        if not first:
            continue
        group = [(unit, first)]
        cursor = first_index
        for pattern in patterns[1:]:
            following = units[cursor + 1:cursor + gap + 2]
            match_found = False
            for index, candidate in enumerate(following, cursor + 1):
                if variant.get("scope") == "sentence" and candidate[0] is not unit[0]:
                    break
                if (variant.get("scope") != "document" and
                        candidate[0]["paragraph"] != unit[0]["paragraph"]):
                    break
                match = pattern.search(candidate[2])
                if match and (not variant.get("sameCapture") or match[1] == first[1]):
                    group.append((candidate, match))
                    cursor = index
                    match_found = True
                    break
            if not match_found:
                break
        if len(group) == len(patterns):
            yield group


def structural_matches(records, rules):
    units = structural_units(records)
    points = Counter()
    for rule, variants in rules:
        used = set()
        for variant in variants:
            for group in sequence_matches(units[variant["unit"]], variant):
                positions = [(record["line"], record["column"] + offset + match.start())
                             for (record, offset, _), match in group]
                if any(position in used for position in positions):
                    continue
                used.update(positions)
                for (record, offset, _), match in group:
                    append_hit(record, rule, offset + match.start(), offset + match.end())
                points[group[0][0][0]["paragraph"]] += rule["weight"]
    return sum(min(MAX_PARAGRAPH_POINTS, value) for value in points.values())


def analyze(text, rules, threshold=None):
    lexical, structural = rules
    records = list(sentences(text))
    points = lexical_matches(records, lexical)
    if structural:
        points += structural_matches(records, structural)
    counts = Counter()
    findings = []
    for record in records:
        hits = record["hits"]
        if not hits:
            continue
        hits.sort(key=lambda hit: (hit["column"], -hit["endColumn"], hit["id"]))
        counts.update(hit["category"] for hit in hits)
        findings.append({key: record[key] for key in ("line", "sentence", "column", "text", "hits")})

    sentence_count = len(records)
    denominator = 2 * max(4, sentence_count) + points
    score = (200 * points + denominator) // (2 * denominator) if sentence_count else None
    return {
        "score": score,
        "sentenceCount": sentence_count,
        "hitCount": sum(counts.values()),
        "categories": dict(counts),
        "findings": findings,
        "threshold": threshold,
        "thresholdExceeded": score is not None and threshold is not None and score >= threshold,
    }


def check_path(path, rules, threshold):
    if path.suffix.lower() not in {".txt", ".md"}:
        raise ValueError(f"只接受 .txt 或 .md 文件：{path.name}")
    return analyze(path.read_text(encoding="utf-8-sig"), rules, threshold)


def print_result(label, path, result):
    score = result["score"]
    shown_score = "无可检查句子" if score is None else f"{score}/100"
    print(f"{label} {path.name} | AI 味分数 {shown_score} | "
          f"{result['sentenceCount']} 句 | {result['hitCount']} 处命中")
    if result["threshold"] is not None and score is not None:
        status = "达到阈值，请复查" if result["thresholdExceeded"] else "低于阈值"
        print(f"阈值 {result['threshold']} | {status}")
    categories = result["categories"]
    print("按类别：" + ("、".join(f"{name} {count} 处" for name, count in categories.items())
                       or "无命中"))
    for finding in result["findings"]:
        print(f"第 {finding['line']} 行 第 {finding['sentence']} 句｜{finding['text']}")
        for hit in finding["hits"]:
            label = hit["label"] if hit["category"] == "结构检测" else hit["category"]
            print(f"  第 {hit['column']}–{hit['endColumn']} 列 "
                  f"[{hit['id']} {label}] {hit['text']}")
            print(f"  原因：{hit['why']}\n  改法示例：{hit['example']}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path, metavar="稿件.txt/md")
    parser.add_argument("after", nargs="?", type=Path, metavar="改后稿.txt/md")
    parser.add_argument("--threshold", type=int, choices=range(101), metavar="0..100",
                        help="分数达到阈值时退出码为 1。")
    parser.add_argument("--json", action="store_true", help="输出 JSON，便于保存和核对。")
    args = parser.parse_args(argv)
    try:
        rules = compile_rules(load_data()["rules"])
        before = check_path(args.before, rules, args.threshold)
        after = check_path(args.after, rules, args.threshold) if args.after else None
    except (OSError, ValueError, KeyError, re.error) as error:
        parser.exit(2, f"检查失败：{error}。请确认文件路径、扩展名和 UTF-8 编码。\n")

    delta = None
    if after and before["score"] is not None and after["score"] is not None:
        delta = after["score"] - before["score"]
    if args.json:
        output = {"before": before, "after": after, "delta": delta} if after else before
        print(json.dumps(output, ensure_ascii=False, indent=2))
    else:
        print_result("改前" if after else "稿件", args.before, before)
        if after:
            print()
            print_result("改后", args.after, after)
            print(f"\n分数变化 {delta:+d}" if delta is not None else "\n分数变化：缺少可比较句子")
        print("分数用于定位表述模式，判断是否改写请结合上下文。")
    target = after if after else before
    return int(target["thresholdExceeded"])


if __name__ == "__main__":
    raise SystemExit(main())
