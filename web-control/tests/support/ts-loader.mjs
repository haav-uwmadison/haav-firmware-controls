import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const root = new URL("../../", import.meta.url);
const hasExtension = specifier => /\.[cm]?[jt]sx?$|\.json$/.test(specifier);

export async function resolve(specifier, context, nextResolve) {
  const local = specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("@/");
  if (local && !hasExtension(specifier) && context.parentURL) {
    const base = specifier.startsWith("@/") ? new URL(specifier.slice(2), root) : new URL(specifier, context.parentURL);
    for (const candidate of [`${base.href}.ts`, `${base.href}/index.ts`]) {
      if (existsSync(new URL(candidate))) return { url: candidate, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (!url.endsWith(".ts") || url.includes("/node_modules/")) return nextLoad(url, context);
  const source = await readFile(new URL(url), "utf8");
  const { outputText } = ts.transpileModule(source, { fileName: url, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: false } });
  return { format: "module", source: outputText, shortCircuit: true };
}
