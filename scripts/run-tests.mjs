// One-shot test runner: starts the built server on a spare port with a throwaway data file and
// WhatsApp webhook env (dry-run: no token, so nothing is ever sent), then runs every test suite.
//   npm run build && npm test
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PORT = String(3300 + Math.floor(Math.random() * 500));
const dir = mkdtempSync(path.join(tmpdir(), "crd-tests-"));
const env = {
  ...process.env, PORT, DATA_FILE: path.join(dir, "store.json"), LLM_DISABLED: "1", OWNER_PIN: "1234", DATABASE_URL: "",
  WHATSAPP_APP_SECRET: "server-test-secret", WHATSAPP_VERIFY_TOKEN: "server-verify", WHATSAPP_TOKEN: "", WHATSAPP_PHONE_NUMBER_ID: "", CLINIC_ID: "dental",
};
const server = spawn(process.execPath, ["dist/server/index.js"], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
const BASE = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}
const run = (file, extra = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [file], { env: { ...env, BASE, ...extra }, stdio: "inherit" });
  p.on("exit", (code) => resolve(code ?? 1));
});
let code = 0;
console.log("\n==== Conversation tests (web chat + owner dashboard) ====");
code ||= await run("scripts/test-conversations.mjs", { WA_SECRET: env.WHATSAPP_APP_SECRET });
console.log("\n==== WhatsApp Cloud API tests ====");
code = (await run("scripts/test-whatsapp.mjs", { WA_SECRET: env.WHATSAPP_APP_SECRET, WA_VERIFY: env.WHATSAPP_VERIFY_TOKEN })) || code;
server.kill("SIGTERM");
rmSync(dir, { recursive: true, force: true });
if (code) console.log("\nServer log (tail):\n" + log.split("\n").slice(-30).join("\n"));
console.log(code ? "\nSOME TESTS FAILED" : "\nALL TESTS PASSED");
process.exit(code);
