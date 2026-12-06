"use strict";

(() => {
  const field = id => document.getElementById(id);
  const exportButton = field("export");
  const demoButton = field("demo");
  const thresholdInput = field("threshold");
  const data = globalThis.DEAI_DATA;
  const engine = globalThis.DEAI;
  let rules;
  try {
    rules = engine.compile(data.rules);
  } catch {
    field("failure").textContent = "规则加载失败。请完整解压后，从原目录双击打开本页。";
    field("failure").hidden = false;
    return;
  }

  field("rule-total").textContent = data.rules.length + " 条规则";
  const editors = ["before", "after"].map(side => ({
    text: field(side + "-text"),
    highlight: field(side + "-highlight"),
    state: field(side + "-state"),
    score: field(side + "-score"),
    count: field(side + "-count"),
    categories: field(side + "-categories"),
    findings: field(side + "-findings"),
    lastText: null,
    result: null,
  }));

  function node(tag, value, className) {
    const element = document.createElement(tag);
    if (value) element.textContent = value;
    if (className) element.className = className;
    return element;
  }

  function syncScroll(editor) {
    editor.highlight.style.width = editor.text.clientWidth + "px";
    editor.highlight.scrollTop = editor.text.scrollTop;
    editor.highlight.scrollLeft = editor.text.scrollLeft;
  }

  function highlights(editor, text, result) {
    const byLine = new Map();
    for (const { line, hits } of result.findings) {
      if (!byLine.has(line)) byLine.set(line, []);
      byLine.get(line).push(...hits);
    }
    const fragment = document.createDocumentFragment();
    text.split("\n").forEach((line, i) => {
      if (i) fragment.append("\n");
      const hits = byLine.get(i + 1);
      if (!hits) {
        fragment.append(line);
        return;
      }
      const chars = Array.from(line);
      let start = 0;
      const ranges = [];
      for (const hit of hits) {
        const previous = ranges.at(-1);
        if (previous && hit.column - 1 < previous[1]) {
          previous[1] = Math.max(previous[1], hit.endColumn);
        } else {
          ranges.push([hit.column - 1, hit.endColumn]);
        }
      }
      for (const [first, last] of ranges) {
        fragment.append(chars.slice(start, first).join(""));
        fragment.append(node("mark", chars.slice(first, last).join("")));
        start = last;
      }
      fragment.append(chars.slice(start).join(""));
    });
    fragment.append("\u200b");
    editor.highlight.replaceChildren(fragment);
    syncScroll(editor);
  }

  function showHit(editor, line, hit) {
    const lines = editor.text.value.split("\n");
    const previous = lines.slice(0, line - 1).reduce((sum, current) => sum + current.length + 1, 0);
    const chars = Array.from(lines[line - 1]);
    const start = previous + chars.slice(0, hit.column - 1).join("").length;
    const end = previous + chars.slice(0, hit.endColumn).join("").length;
    editor.text.focus();
    editor.text.setSelectionRange(start, end);
    // 测量选中文本前的换行，把它滚动到编辑框的可见区域。
    const probe = node("pre", editor.text.value.slice(0, start) + "\u200b", "highlights");
    probe.style.width = editor.text.clientWidth + "px";
    probe.style.height = "auto";
    probe.style.bottom = "auto";
    probe.style.visibility = "hidden";
    editor.text.parentElement.append(probe);
    const lineHeight = parseFloat(getComputedStyle(editor.text).lineHeight);
    editor.text.scrollTop = Math.max(0, probe.offsetHeight - editor.text.clientHeight / 2 - lineHeight);
    probe.remove();
    syncScroll(editor);
  }

  function renderFindings(editor, result) {
    editor.count.textContent = result.hitCount + " 处命中";
    editor.categories.replaceChildren(...Object.entries(result.categories).map(([name, count]) =>
      node("span", name + " " + count, "category")
    ));

    if (!result.hitCount) {
      const message = result.score === null ? "输入正文后查看命中。" : "这版未命中清单中的表达。";
      editor.findings.replaceChildren(node("p", message, "empty"));
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const finding of result.findings) {
      const details = node("details");
      const sentence = finding.text.length > 72 ? finding.text.slice(0, 72) + "…" : finding.text;
      details.append(node("summary", "第 " + finding.line + " 行 · " + sentence));
      for (const hit of finding.hits) {
        const item = node("div", "", "hit");
        const jump = node("button", "第 " + hit.column + "–" + hit.endColumn + " 列 · " + hit.text, "jump");
        jump.type = "button";
        jump.addEventListener("click", () => showHit(editor, finding.line, hit));
        const name = hit.category === "结构检测" ? hit.label : hit.category;
        item.append(jump, node("p", name + " · " + hit.why), node("p", "例 " + hit.example));
        details.append(item);
      }
      fragment.append(details);
    }
    editor.findings.replaceChildren(fragment);
  }

  function thresholdValue() {
    const value = thresholdInput.valueAsNumber;
    return Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
  }

  function refresh() {
    const threshold = thresholdValue();
    for (const editor of editors) {
      const text = engine.normalize(editor.text.value);
      if (text !== editor.lastText) {
        editor.result = engine.analyze(text, rules);
        editor.lastText = text;
        highlights(editor, text, editor.result);
        renderFindings(editor, editor.result);
      }
      const score = editor.result.score;
      editor.result.threshold = threshold;
      editor.result.thresholdExceeded = score !== null && threshold !== null && score >= threshold;
      editor.score.textContent = score ?? "—";
      editor.state.dataset.over = editor.result.thresholdExceeded;
      editor.state.textContent = score === null ? (text.trim() ? "无可检查句子" : "待输入") :
        (threshold === null ? "未设阈值" : editor.result.thresholdExceeded ? "达到阈值 · 请复查" : "低于阈值");
    }
    const [before, after] = editors.map(editor => editor.result.score);
    const change = field("delta");
    const delta = before === null || after === null ? null : after - before;
    change.textContent = delta === null ? "—" : delta > 0 ? "+" + delta : String(delta);
    change.dataset.trend = delta < 0 ? "down" : delta > 0 ? "up" : "";
    exportButton.disabled = delta === null;
  }

  function fenced(text) {
    const longest = [...text.matchAll(/`+/g)].reduce((max, match) => Math.max(max, match[0].length), 2);
    const fence = "`".repeat(longest + 1);
    return fence + "text\n" + text + "\n" + fence;
  }

  function buildReport() {
    const [before, after] = editors.map(editor => editor.result);
    const report = [
      "# 中文改稿对照报告",
      "",
      "改前 " + before.score + " / 100，改后 " + after.score + " / 100，变化 " + field("delta").textContent + " 分。",
      "规则 " + data.rules.length + " 条，复查阈值 " + (before.threshold ?? "未设置") + "。",
      "",
      "分数反映表述模式的命中密度。稿件作者及稿件事实需另行核实。",
    ];
    editors.forEach((editor, index) => {
      const result = editor.result;
      const summary = Object.entries(result.categories).map(([name, count]) => name + " " + count + " 处");
      report.push("", "## " + (index ? "改后稿" : "改前稿"), "",
        result.sentenceCount + " 句，" + result.hitCount + " 处命中。" +
        (result.thresholdExceeded ? "达到复查阈值。" : ""),
        summary.join("、") || "无命中", "", fenced(editor.lastText), "", "### 命中明细", "");
      for (const finding of result.findings) {
        report.push("- 第 " + finding.line + " 行第 " + finding.sentence + " 句");
        for (const hit of finding.hits) {
          report.push("  - 第 " + hit.column + "–" + hit.endColumn + " 列 · " + hit.id + " " +
            (hit.category === "结构检测" ? hit.label : hit.category) + " · " + hit.text.replace(/[<>&]/g, character =>
              ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[character]));
          report.push("    - 原因：" + hit.why + "\n    - 改法示例：" + hit.example);
        }
      }
      if (!result.hitCount) report.push("无命中。");
    });
    return report.join("\n") + "\n";
  }

  let pending;
  for (const editor of editors) {
    editor.text.addEventListener("input", () => {
      clearTimeout(pending);
      pending = setTimeout(refresh, 120);
    });
    editor.text.addEventListener("scroll", () => syncScroll(editor));
    new ResizeObserver(() => syncScroll(editor)).observe(editor.text);
  }
  thresholdInput.addEventListener("input", refresh);
  demoButton.addEventListener("click", () => {
    if (editors.some(editor => editor.text.value.trim()) &&
        !window.confirm("载入样稿会替换两个输入框里的文字。继续吗？")) return;
    editors[0].text.value = data.demo.before;
    editors[1].text.value = data.demo.after;
    refresh();
  });
  exportButton.addEventListener("click", () => {
    refresh();
    if (exportButton.disabled) return;
    const url = URL.createObjectURL(new Blob([buildReport()], { type: "text/markdown;charset=utf-8" }));
    const link = node("a");
    link.href = url;
    link.download = "中文改稿对照报告.md";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    field("announcement").textContent = "已请求浏览器下载对照报告。";
  });

  demoButton.disabled = false;
  refresh();
})();
