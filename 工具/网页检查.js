"use strict";

globalThis.DEAI = (() => {
  const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const quoteLine = /^[ \t]*>/;
  const markdownStart = /^[ \t]*(?:#{1,6}[ \t]+|[-+*][ \t]+|[0-9]+[.)][ \t]+)?/;
  const protectedPattern = /(`+)[^`]+\1(?!`)|“[^”]*”|「[^」]*」|『[^』]*』|\]\([^)]*\)|https?:\/\/[^\s<>，。！？；、）”」』]+/g;
  const sentenceEnd = /[。！？!?；;…]+|[.]+(?=[ \t]|$)/g;
  const clauseEnd = /[，,、：:]+/g;
  const headingPattern = /^ {0,3}#{1,6}[ \t]+/;
  const hasWord = /[\p{L}\p{N}]/u;
  const maxSentencePoints = 8;
  const maxParagraphPoints = 8;

  function normalize(text) {
    return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  }

  function* sentences(text) {
    let fence = null;
    let paragraph = 0;
    let newParagraph = true;
    const lines = normalize(text).split("\n");
    for (const [lineIndex, original] of lines.entries()) {
      const marker = original.match(fencePattern);
      if (fence) {
        if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
        continue;
      }
      if (marker) {
        fence = marker[1];
        newParagraph = true;
        continue;
      }
      if (!original.trim() || quoteLine.test(original)) {
        newParagraph = true;
        continue;
      }
      const heading = headingPattern.test(original);
      if (newParagraph || heading) paragraph += 1;
      newParagraph = heading;

      const visible = original.replace(protectedPattern, match => "\0".repeat(match.length));
      let cursor = visible.match(markdownStart)[0].length;
      let sentence = 0;
      const ends = Array.from(visible.slice(cursor).matchAll(sentenceEnd),
                              match => cursor + match.index + match[0].length);
      // 字符列按 Unicode 码点数计算，和命令行一致。
      const columnAt = /[\uD800-\uDBFF]/.test(original)
        ? index => Array.from(original.slice(0, index)).length + 1
        : index => index + 1;
      for (const end of [...ends, original.length]) {
        const fragment = visible.slice(cursor, end);
        const scan = fragment.replace(/^[ \t\x00]+/, "");
        if (hasWord.test(scan)) {
          const offset = cursor + fragment.length - scan.length;
          sentence += 1;
          yield {
            line: lineIndex + 1, sentence, column: columnAt(offset), columnAt, offset,
            text: original.slice(offset, end), scan, paragraph, heading, hits: [],
          };
        }
        cursor = end;
      }
    }
  }

  function compile(rules) {
    const lexical = [];
    const structural = [];
    for (const rule of rules) {
      if (!rule.variants) {
        lexical.push([rule, new RegExp(rule.regex, "gu")]);
        continue;
      }
      const variants = rule.variants.map(variant => {
        const patterns = variant.patterns.map(pattern => new RegExp(pattern, "u"));
        return {
          ...variant,
          patterns: Array.from({ length: variant.repeat ?? 1 }, () => patterns).flat(),
        };
      });
      structural.push([rule, variants]);
    }
    return { lexical, structural };
  }

  function appendHit(record, rule, start, end) {
    record.hits.push({
      id: rule.id, label: rule.label, category: rule.category, column: record.columnAt(record.offset + start),
      endColumn: record.columnAt(record.offset + end) - 1, text: record.text.slice(start, end),
      why: rule.why, example: rule.example, weight: rule.weight,
    });
  }

  function lexicalMatches(records, rules) {
    let points = 0;
    for (const record of records) {
      const candidates = rules.flatMap(([rule, regex]) =>
        Array.from(record.scan.matchAll(regex), match => ({
          start: match.index, end: match.index + match[0].length, rule,
        }))
      );
      candidates.sort((a, b) => a.start - b.start || b.end - a.end ||
        b.rule.weight - a.rule.weight || a.rule.id.localeCompare(b.rule.id));
      let takenUntil = 0;
      for (const { start, end, rule } of candidates) {
        if (start < takenUntil || start === end) continue;
        appendHit(record, rule, start, end);
        takenUntil = end;
      }
      points += Math.min(maxSentencePoints, record.hits.reduce((sum, hit) => sum + hit.weight, 0));
    }
    return points;
  }

  function structuralUnits(records) {
    const units = { clause: [], opening: [], ending: [], paragraphStarts: [] };
    const paragraphs = new Map();
    for (const record of records) {
      if (record.heading) continue;
      const sentence = { record, offset: 0, text: record.scan };
      if (!paragraphs.has(record.paragraph)) paragraphs.set(record.paragraph, []);
      paragraphs.get(record.paragraph).push(sentence);
      let cursor = 0;
      const spans = Array.from(record.scan.matchAll(clauseEnd),
                              match => [match.index, match.index + match[0].length]);
      spans.push([record.scan.length, record.scan.length]);
      for (const [end, nextStart] of spans) {
        const fragment = record.scan.slice(cursor, end).replace(/^[ \t\x00]+/, "");
        if (hasWord.test(fragment)) {
          units.clause.push({ record, offset: end - fragment.length, text: fragment });
        }
        cursor = nextStart;
      }
    }
    for (const [index, paragraph] of Array.from(paragraphs.values()).entries()) {
      units.paragraphStarts.push(paragraph[0]);
      if (index === 0) units.opening.push(paragraph[0]);
      if (index > 0 || paragraph.length > 1) units.ending.push(paragraph.at(-1));
    }
    return units;
  }

  function* sequenceMatches(units, variant) {
    const { patterns, gap = 0, scope, sameCapture } = variant;
    for (const [firstIndex, unit] of units.entries()) {
      const first = patterns[0].exec(unit.text);
      if (!first) continue;
      const group = [[unit, first]];
      let cursor = firstIndex;
      for (const pattern of patterns.slice(1)) {
        let matchFound = false;
        const bound = Math.min(units.length, cursor + gap + 2);
        for (let index = cursor + 1; index < bound; index += 1) {
          const candidate = units[index];
          if (scope === "sentence" && candidate.record !== unit.record) break;
          if (scope !== "document" && candidate.record.paragraph !== unit.record.paragraph) break;
          const match = pattern.exec(candidate.text);
          if (match && (!sameCapture || match[1] === first[1])) {
            group.push([candidate, match]);
            cursor = index;
            matchFound = true;
            break;
          }
        }
        if (!matchFound) break;
      }
      if (group.length === patterns.length) yield group;
    }
  }

  function structuralMatches(records, rules) {
    const units = structuralUnits(records);
    const points = new Map();
    for (const [rule, variants] of rules) {
      const used = new Set();
      for (const variant of variants) {
        for (const group of sequenceMatches(units[variant.unit], variant)) {
          const positions = group.map(([{ record, offset }, match]) =>
            record.line + ":" + record.columnAt(record.offset + offset + match.index));
          if (positions.some(position => used.has(position))) continue;
          for (const position of positions) used.add(position);
          for (const [{ record, offset }, match] of group) {
            const start = offset + match.index;
            appendHit(record, rule, start, start + match[0].length);
          }
          const paragraph = group[0][0].record.paragraph;
          points.set(paragraph, (points.get(paragraph) ?? 0) + rule.weight);
        }
      }
    }
    return Array.from(points.values()).reduce((sum, value) =>
      sum + Math.min(maxParagraphPoints, value), 0);
  }

  function analyze(text, rules, threshold = null) {
    const records = Array.from(sentences(text));
    let points = lexicalMatches(records, rules.lexical);
    if (rules.structural.length) points += structuralMatches(records, rules.structural);
    const categories = {};
    const findings = [];
    let hitCount = 0;

    for (const { line, sentence, column, text: original, hits } of records) {
      if (!hits.length) continue;
      hits.sort((a, b) => a.column - b.column || b.endColumn - a.endColumn ||
        a.id.localeCompare(b.id));
      for (const hit of hits) categories[hit.category] = (categories[hit.category] || 0) + 1;
      hitCount += hits.length;
      findings.push({ line, sentence, column, text: original, hits });
    }
    const sentenceCount = records.length;
    const denominator = 2 * Math.max(4, sentenceCount) + points;
    const score = sentenceCount ? Math.round(100 * points / denominator) : null;
    return {
      score, sentenceCount, hitCount, categories, findings, threshold,
      thresholdExceeded: score !== null && threshold !== null && score >= threshold,
    };
  }

  return { normalize, compile, analyze };
})();
