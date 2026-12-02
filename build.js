#!/usr/bin/env node
"use strict";

/* =========================================================
   BUILD — junta src/NN-*.js em public/game.js

   Uso:
     node build.js           gera public/game.js e sincroniza as versões
     node build.js --check   só confere (sintaxe + versões), sem escrever

   O que sincroniza a partir do package.json ("buildNumber" / "buildTag"):
     • public/index.html  ->  game.js?v=<buildNumber>
     • public/sw.js       ->  CACHE_NAME = "vcl-v<buildNumber>"
     • BUILD_TAG dentro do jogo (placeholder __BUILD_TAG__)

   Todas as partes viram UM módulo só (mesmo escopo), então o
   comportamento é idêntico ao do game.js original de arquivo único.
   ========================================================= */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = __dirname;
const SRC = path.join(ROOT, "src");
const PUB = path.join(ROOT, "public");
const CHECK_ONLY = process.argv.includes("--check");

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const buildNumber = Number(pkg.buildNumber) || 1;
const buildTag = String(pkg.buildTag || "dev");

const parts = fs.readdirSync(SRC).filter(f => /^\d\d-[\w-]+\.js$/.test(f)).sort();
if (!parts.length) { console.error("Nenhuma parte em src/."); process.exit(1); }

let out = "";
for (const f of parts) {
  const body = fs.readFileSync(path.join(SRC, f), "utf8");
  out += "/* >>> src/" + f + " */\n" + body + (body.endsWith("\n") ? "" : "\n");
}
out = out.replace(/__BUILD_TAG__/g, buildTag);
if (out.includes("__BUILD_TAG__")) { console.error("Placeholder __BUILD_TAG__ não substituído."); process.exit(1); }

// 1) sintaxe do bundle (pega também declarações duplicadas entre partes)
const tmp = path.join(os.tmpdir(), "gta-bundle-check-" + process.pid + ".mjs");
fs.writeFileSync(tmp, out);
const chk = spawnSync(process.execPath, ["--check", tmp], { encoding: "utf8" });
fs.unlinkSync(tmp);
if (chk.status !== 0) {
  console.error("ERRO de sintaxe no bundle:\n" + chk.stderr);
  process.exit(1);
}

const idxPath = path.join(PUB, "index.html");
const swPath = path.join(PUB, "sw.js");
const idx = fs.readFileSync(idxPath, "utf8");
const sw = fs.readFileSync(swPath, "utf8");
// Endereço do CDN de assets: a fonte única é ASSET_CDN_BASE em src/01-core.js.
// O build copia o mesmo endereço (com a tag @vN) pra index.html, manifest.json e server.js.
const cdnMatch = /const ASSET_CDN_BASE = "(https:\/\/cdn\.jsdelivr\.net\/gh\/[^"]+)"/.exec(out);
const CDN_BASE = cdnMatch ? cdnMatch[1] : "";
const CDN_RE = /https:\/\/cdn\.jsdelivr\.net\/gh\/[^\/"'\s]+\/[^\/@"'\s]+@[^\/"'\s]+/g;
const syncCdn = t => (CDN_BASE ? t.replace(CDN_RE, CDN_BASE) : t);
const manPath = path.join(PUB, "manifest.json");
const srvPath = path.join(ROOT, "server.js");
const man = fs.readFileSync(manPath, "utf8"), manNew = syncCdn(man);
const srv = fs.readFileSync(srvPath, "utf8"), srvNew = syncCdn(srv);

const idxNew = syncCdn(idx.replace(/(game\.js\?v=)\d+/, "$1" + buildNumber));
const swNew = sw.replace(/(const CACHE_NAME = "vcl-v)\d+(")/, "$1" + buildNumber + "$2");

if (CHECK_ONLY) {
  const bundle = path.join(PUB, "game.js");
  const same = fs.existsSync(bundle) && fs.readFileSync(bundle, "utf8") === out;
  const problems = [];
  if (!same) problems.push("public/game.js está desatualizado (rode: node build.js)");
  if (idx !== idxNew) problems.push("index.html com versão diferente do package.json");
  if (sw !== swNew) problems.push("sw.js com versão diferente do package.json");
  if (man !== manNew) problems.push("manifest.json com endereço do CDN diferente de src/01-core.js (rode: node build.js)");
  if (srv !== srvNew) problems.push("server.js com endereço do CDN diferente de src/01-core.js (rode: node build.js)");
  if (problems.length) { console.error("✗ " + problems.join("\n✗ ")); process.exit(1); }
  console.log("✓ tudo em dia (" + parts.length + " partes, build " + buildNumber + ")");
  process.exit(0);
}

fs.writeFileSync(path.join(PUB, "game.js"), out);
if (idx !== idxNew) fs.writeFileSync(idxPath, idxNew);
if (sw !== swNew) fs.writeFileSync(swPath, swNew);
if (man !== manNew) fs.writeFileSync(manPath, manNew);
if (srv !== srvNew) fs.writeFileSync(srvPath, srvNew);
console.log("✓ public/game.js gerado — " + parts.length + " partes, " + (out.length / 1024).toFixed(0) + " KB");
console.log("✓ versão " + buildNumber + " (" + buildTag + ") aplicada em index.html e sw.js");
