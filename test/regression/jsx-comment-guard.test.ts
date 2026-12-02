/**
 * 护栏：JSX children 里的行注释（两个斜杠开头）不是注释，是文字——会原样渲染到界面上（2026-12-02 一天犯了两次：
 * ChatPanel 输入框上面多了一行「两个斜杠 原型 v7 的 .composer…」，StatusPanel 顶部多了一行「两个斜杠 第 4 期 K5…」；
 * tsc / eslint / 单测全绿，只有截图看得见）。
 *
 * 规矩：JSX 标签之间（children 位置）只能写花括号包起来的星号注释；行注释只能出现在 opening tag 的属性之间，
 * 或括号表达式里（三目运算的分支）。本测试用 TypeScript 的 AST 扫 src/mainview 下所有 .tsx：
 * 任何 JsxText 节点（标签之间的裸文字）以行注释或星号注释开头即红。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(process.cwd(), "src", "mainview");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/** 收集 JSX 标签之间裸文字（JsxText）以 // 或 /* 开头的节点 */
export function findLineCommentsInJsxChildren(sourceText: string, fileName = "file.tsx"): string[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const text = node.getText(sourceFile).trim();
      if (text.startsWith("//") || text.startsWith("/*")) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        hits.push(`${fileName}:${line + 1}: ${text.split("\n")[0].slice(0, 80)}`);
      }
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return hits;
}

describe("no `//` line comments in JSX children", () => {
  it("the detector itself catches the two shapes that bit us", () => {
    const fragmentChild = `export function A() {
  return (
    <>
      // 这行会被渲染成文字
      <div />
    </>
  );
}`;
    const elementChild = `export function B() {
  return (
    <div className="x">
      // 这行也会
      <span />
    </div>
  );
}`;
    expect(findLineCommentsInJsxChildren(fragmentChild)).toHaveLength(1);
    expect(findLineCommentsInJsxChildren(elementChild)).toHaveLength(1);
  });

  it("the legal shapes stay clean: {/* */} in children, // between attributes, // inside a parenthesized expression", () => {
    const legal = `export function C({ ok }: { ok: boolean }) {
  return (
    <div
      // 属性之间可以写行注释
      className="x"
    >
      {/* children 位置要用这个 */}
      {ok ? (
        // 括号表达式里也可以
        <span />
      ) : null}
    </div>
  );
}`;
    expect(findLineCommentsInJsxChildren(legal)).toEqual([]);
  });

  it("no .tsx under src/mainview renders a comment as text", () => {
    const files = walk(ROOT).filter((f) => f.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.flatMap((file) =>
      findLineCommentsInJsxChildren(readFileSync(file, "utf8"), file.slice(process.cwd().length + 1)),
    );
    expect(offenders, offenders.join("\n")).toEqual([]);
  });
});
