/**
 * Drives the dashboard in a real browser. Everything behind it is real too: the API, the worker, Postgres and the
 * contracts, on a local copy of Base Sepolia. Only the wallet app is a stand-in, and it signs with a real key.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { serve } from "@hono/node-server";
import { type Page, chromium } from "playwright";
import { type Hex, hexToString } from "viem";
import { account, startHarness } from "../../api/test/harness";

process.env.FORK_PORT = "8545";
const URL = "http://localhost:3000";
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const h = await startHarness();
const server = serve({ fetch: h.app.fetch, port: 4010, hostname: "127.0.0.1" });
const worker = h.newWorker();
await worker.start();
const web = spawn("node_modules/.bin/next", ["start", "-p", "3000"], { stdio: "ignore" });
const browser = await chromium.launch();

let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`); };

/** Announces a wallet app the way browser extensions do (EIP-6963). `owner.reject` makes it decline. */
async function openAs(owner: { key: ReturnType<typeof account>; reject?: boolean; asked: string[] }, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await context.newPage();
  await page.exposeFunction("walletRequest", async ({ method, params }: { method: string; params: string[] }) => {
    owner.asked.push(method);
    if (method === "eth_requestAccounts" || method === "eth_accounts") return { result: [owner.key.address] };
    if (method === "eth_chainId") return { result: "0x14a34" };
    if (owner.reject) return { error: { code: 4001, message: "User rejected the request." } };
    if (method === "personal_sign") return { result: await owner.key.signMessage({ message: hexToString(params[0] as Hex) }) };
    if (method === "eth_signTypedData_v4") {
      const { domain, types, primaryType, message } = JSON.parse(params[1]);
      delete types.EIP712Domain;
      return { result: await owner.key.signTypedData({ domain, types, primaryType, message }) };
    }
    return { error: { code: 4200, message: `Unsupported: ${method}` } };
  });
  // Text, not a function: the TypeScript runner adds helpers that do not exist inside the page.
  await page.addInitScript({ content: `(() => {
    const provider = { request: async (args) => {
      const { result, error } = await window.walletRequest(args);
      if (error) throw Object.assign(new Error(error.message), { code: error.code });
      return result;
    }, on() {}, removeListener() {} };
    const icon = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24'%3E%3Crect width='24' height='24' rx='6' fill='%23545c56'/%3E%3C/svg%3E";
    const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info: { uuid: "test", name: "Test Wallet", icon, rdns: "test.wallet" }, provider }) }));
    window.addEventListener("eip6963:requestProvider", announce);
    announce();
  })()` });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("401")) errors.push(m.text()); });
  return { page, errors, context };
}
const shoot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
const visible = async (page: Page, text: string | RegExp, timeout = 15_000) => page.getByText(text).first().waitFor({ timeout }).then(() => true, () => false);
const press = (page: Page, name: string | RegExp) => page.getByRole("button", { name }).first().click();
/**
 * Changes the API's replies until the returned function is called. The route itself stays in place:
 * Playwright breaks replies still being changed when a route is removed, which crashed the run.
 */
async function fakeReplies(page: Page, url: string, change: (body: Record<string, unknown>) => unknown) {
  let on = true;
  await page.route(url, async (route) => {
    if (!on) return route.continue();
    const res = await route.fetch();
    await route.fulfill({ response: res, json: change(await res.json()) });
  });
  return () => { on = false; };
}

try {
  for (let i = 0; !(await fetch(URL).then((r) => r.ok, () => false)); i++) { if (i > 100) throw new Error("The site did not start"); await new Promise((r) => setTimeout(r, 100)); }

  const human = { key: account(), asked: [] as string[], reject: true };
  const { page, errors } = await openAs(human);
  const requests: number[] = [];
  page.on("request", (r) => { if (r.url().includes("/api/wally/")) requests.push(Date.now()); });
  const headers = (await page.goto(`${URL}/app`))!.headers();
  check("no other site may frame the dashboard", headers["content-security-policy"] === "frame-ancestors 'none'");
  await visible(page, "Test Wallet");
  await shoot(page, "1-sign-in");
  await press(page, "Test Wallet");
  check("declining to sign in is explained", await visible(page, "You declined the request in your wallet app."));
  human.reject = false;
  await press(page, "Test Wallet");
  check("signed in", await visible(page, "Create your first wallet"));

  await page.getByLabel("Wallet name").fill("Travel agent");
  await press(page, "Create wallet");
  check("wallet created but not deployed", await visible(page, "This address is reserved for you") && await visible(page, "Not deployed"));
  const { rows: [row] } = await h.db.query("SELECT encode(address, 'hex') AS address FROM wallets");
  check("the full address is shown", (await page.locator("code").allInnerTexts()).some((t) => t.toLowerCase() === `0x${row.address}`));
  await shoot(page, "2-undeployed");
  await press(page, "Deploy wallet");
  check("deployment finishes by itself and ownership is confirmed on-chain", await visible(page, "Only owner, confirmed on-chain", 30_000));

  const agent = account();
  await page.getByLabel("Agent name").fill("Trip planner");
  await page.getByLabel("Agent address").fill(human.key.address);
  await press(page, "Review access");
  check("the owner's own key is refused as an agent", await visible(page, "An agent needs its own key."));
  await page.getByLabel("Agent address").fill(agent.address);
  await press(page, "Review access");
  check("the decoded transaction names the agent and the limit", await visible(page, new RegExp(`Let ${agent.address} make one kind of call: a transfer of 0 USDC to you`)));
  await shoot(page, "3-review");
  human.reject = true;
  await press(page, "Sign with Test Wallet");
  check("declining to sign changes nothing", await visible(page, "You declined the request") && (await h.db.query("SELECT FROM owner_actions WHERE signature IS NOT NULL")).rowCount === 0);
  human.reject = false;
  await press(page, "Sign with Test Wallet");
  check("agent linked", await visible(page, "Has access", 30_000));
  check("the page says the agent cannot pay anyone", await visible(page, "It cannot pay anyone."));
  // Hold the page in its waiting state. Two endpoints every two seconds is about eight requests.
  const stopWaiting = await fakeReplies(page, "**/delegation", (body) => ({ ...body, ownerActions: [{ id: "act_x", kind: "revoke_agent", status: "submitted" }] }));
  await visible(page, "Removing access on Base Sepolia", 20_000);
  const start = requests.length;
  await page.waitForTimeout(6_000);
  check("waiting polls steadily and does not flood the API", requests.length - start >= 4 && requests.length - start <= 12, `${requests.length - start} requests in 6 seconds`);
  stopWaiting();
  await page.getByRole("button", { name: "Remove access" }).waitFor();
  await page.getByText("Remove access without Wally").click();
  check("shows what is needed to act without Wally", await visible(page, "Module to remove"));
  await shoot(page, "4-linked");

  // The signature must come from the owner, even if the browser is signed in.
  await press(page, "Remove access");
  await visible(page, "Review the removal");
  const real = human.key;
  human.key = account();
  await press(page, "Sign with Test Wallet");
  check("another account in the wallet app is refused", await visible(page, "using a different account"));
  human.key = real;
  await page.reload();
  check("a request survives a reload", await visible(page, "Review the removal"));
  await shoot(page, "5-removal");
  await press(page, "Sign with Test Wallet");
  check("access removed", await visible(page, "Agent access removed", 30_000) && await visible(page, "Link an agent by its public address"));
  check("only the expected wallet requests were made", human.asked.every((m) => ["eth_requestAccounts", "eth_chainId", "personal_sign", "eth_signTypedData_v4"].includes(m)), [...new Set(human.asked)]);

  // A lying API: the transaction to sign secretly makes someone else an owner.
  await page.getByRole("combobox", { name: "Agent" }).selectOption({ label: "Trip planner" });
  const stopTampering = await fakeReplies(page, "**/prepare", (body) => ({
    ...body, safeTx: { ...body.safeTx as object, to: `0x${row.address}`, operation: 0, data: `0x0d582f13${"0".repeat(24)}${agent.address.slice(2)}${"0".repeat(63)}1` },
  }));
  await press(page, "Review access");
  check("a tampered transaction is refused, with nothing to sign", await visible(page, "Refusing to describe this transaction") && await page.getByRole("button", { name: /Sign with/ }).count() === 0);
  stopTampering();
  await press(page, "Cancel");
  await visible(page, "Link an agent by its public address");

  // A lying API: another address in place of the wallet's.
  const stopSwapping = await fakeReplies(page, "**/wallets?limit=100", (body) => ({ ...body, data: (body.data as object[]).map((w) => ({ ...w, address: agent.address })) }));
  await page.reload();
  check("a swapped wallet address is caught", await visible(page, "does not match its owner"));
  stopSwapping();

  h.rpc.fault = "down";
  await page.reload();
  check("an API without chain access does not hide the balance the browser reads itself", await visible(page, "Read from Base Sepolia by your browser"));
  h.rpc.fault = "none";
  const unexpected = errors.filter((e) => !/status of (4\d\d|503)/.test(e));
  check("no script errors", unexpected.length === 0, unexpected);

  const phone = await openAs(human, { width: 375, height: 800 });
  await phone.page.goto(`${URL}/app`);
  await press(phone.page, "Test Wallet");
  await visible(phone.page, "Only owner, confirmed on-chain");
  check("fits a phone", await phone.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shoot(phone.page, "6-phone");
  await phone.page.getByRole("button", { name: "Sign out" }).click();
  check("signed out", await visible(phone.page, "Sign in with your wallet app"));
} catch (error) {
  failures++;
  console.error(error);
} finally {
  await Promise.all(browser.contexts().flatMap((c) => c.pages()).map((p) => p.unrouteAll({ behavior: "ignoreErrors" })));
  await browser.close();
  web.kill();
  await worker.stop();
  server.close();
  await h.stop();
}
console.log(failures ? `${failures} FAILED` : "All browser checks passed");
process.exit(failures ? 1 : 0);
