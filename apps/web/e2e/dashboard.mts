/**
 * Drives the dashboard in a real browser. Everything behind it is real too: the API, the worker, Postgres and the
 * contracts, on a local copy of Base Sepolia. Only the wallet app is a stand-in, and it signs with a real key.
 */
import { execFile, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { serve } from "@hono/node-server";
import { type Page, chromium } from "playwright";
import { type Hex, encodeFunctionData, hexToString, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { agentTypedData, approvalKey, attachAgentSignature, checkSalt, compilePolicy, encodeApproval, encodeInstallPolicy, encodePolicyCall, encodeTransfer, predictRoles, readAllowances } from "@wally/shared";
import { account, startHarness, startReceiver } from "../../api/test/harness";

process.env.FORK_PORT = "8545";
const URL = "http://localhost:3000";
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const h = await startHarness();
const server = serve({ fetch: h.app.fetch, port: 4010, hostname: "127.0.0.1" });
const receiver = await startReceiver();
const worker = h.newWorker(undefined, { ca: receiver.ca });
await worker.start();
const web = spawn("node_modules/.bin/next", ["start", "-p", "3000"], { stdio: "ignore" });
const browser = await chromium.launch();

let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`); };

/** Announces a wallet app the way browser extensions do (EIP-6963). `owner.reject` makes it decline. */
async function openAs(owner: { key: ReturnType<typeof account>; reject?: boolean; asked: string[] }, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  context.setDefaultTimeout(10_000);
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
/** Opens one of the tabs of the wallet on screen. */
const show = (page: Page, tab: "Overview" | "Approvals" | "Rules" | "Payments" | "Activity") => page.getByRole("navigation", { name: "Wallet", exact: true }).getByRole("button", { name: tab }).click();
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
  /**
   * This script does in a minute what takes a person an hour. If that has used up most of the 300 requests that the API
   * allows in a minute, this waits for the next minute. Like the API, it counts from the first request of each one.
   */
  const pace = async () => {
    let start = 0, count = 0;
    for (const t of requests) { if (t > start + 60_000) { start = t; count = 0; } count++; }
    if (count > 150) await new Promise((r) => setTimeout(r, Math.max(0, start + 61_000 - Date.now())));
  };
  const headers = (await page.goto(`${URL}/app`))!.headers();
  check("no other site may frame the dashboard", headers["content-security-policy"] === "frame-ancestors 'none'");
  await visible(page, "Test Wallet");
  await shoot(page, "1-sign-in");
  await press(page, "Test Wallet");
  check("declining to sign in is explained", await visible(page, "You declined the request in your wallet app."));
  human.reject = false;
  await press(page, "Test Wallet");
  const as = await h.signIn(human.key); // the same owner, using the API directly
  check("signed in", await visible(page, "Create your first wallet"));

  await page.getByLabel("Wallet name").fill("Travel agent");
  await press(page, "Create wallet");
  check("wallet created but not deployed", await visible(page, "This address is reserved for you") && await visible(page, "Not deployed"));
  const { rows: [row] } = await h.db.query("SELECT encode(address, 'hex') AS address FROM wallets");
  check("the full address is shown", (await page.locator("code").allInnerTexts()).some((t) => t.toLowerCase() === `0x${row.address}`));
  await shoot(page, "2-undeployed");
  await press(page, "Deploy wallet");
  check("deployment finishes by itself and ownership is confirmed on-chain", await visible(page, "Only owner, confirmed on-chain", 30_000));

  await press(page, "Set spending rules");
  check("a tab can be linked to", await visible(page, "Agent spending") && page.url().includes("tab=rules"));

  const agentKey = generatePrivateKey(), agent = privateKeyToAccount(agentKey), shop = account().address;
  await as.fund(`0x${row.address}`);
  const setLimits = async (each: string, day: string) => { await page.getByLabel("USDC each payment").fill(each); await page.getByLabel("USDC each day").fill(day); };
  await page.getByLabel("Agent name").fill("Trip planner");
  await page.getByLabel("Agent address").fill(human.key.address);
  await setLimits("50", "10");
  await page.getByLabel("Recipient 1 name").fill("Hotel supplier");
  await page.getByLabel("Recipient 1 address").fill(`0x${row.address}`);
  await press(page, "Review policy");
  check("mistakes are marked beside the field", await visible(page, "This must be at least the per-payment limit.") && await visible(page, "This belongs to this wallet."));
  await shoot(page, "3-form");
  await setLimits("5", "10");
  await page.getByLabel("USDC each week (optional)").fill("25");
  await page.getByLabel("Recipient 1 address").fill(shop);
  await press(page, "Review policy");
  check("the owner's own key is refused as an agent", await visible(page, "An agent needs its own key."));
  await page.getByLabel("Agent address").fill(agent.address);
  await press(page, "Add a contract");
  await page.getByLabel("Contract 1 address").fill(account().address);
  await page.getByLabel("Contract 1 methods").fill("claim(uint256)");
  await press(page, "Review policy");
  check("an address without a contract is refused", await visible(page, "This has no contract on Base Sepolia."));
  await press(page, "Remove contract 1");
  await press(page, "Review policy");
  check("the review shows the rules read from the transaction", await visible(page, "Up to 5 USDC a payment, 10 USDC a day, 25 USDC a week") && await visible(page, shop) && await visible(page, new RegExp(`Let ${agent.address} spend within the rules shown here`)));
  await shoot(page, "4-review");
  human.reject = true;
  await press(page, "Sign with Test Wallet");
  check("declining to sign changes nothing", await visible(page, "You declined the request") && (await h.db.query("SELECT FROM owner_actions WHERE signature IS NOT NULL")).rowCount === 0);
  human.reject = false;
  await press(page, "Sign with Test Wallet");
  check("the policy is in force, with the full budget", await visible(page, "Can spend", 30_000) && await visible(page, "10 USDC of 10 left today"));

  // The agent pays, tries too much, and pays without asking Wally.
  const { rows: [{ wallet_id: walletId, agent_id: agentId }] } = await h.db.query("SELECT wallet_id, agent_id FROM delegations");
  const spender = await as.agentClient(agentId, agent);
  const pay = (amount: string, to = shop) => ({ type: "transfer", token: "USDC", to, amount });
  await spender.submit(walletId, pay("4"));
  await spender.submit(walletId, pay("8", account().address));
  check("a payment and what is left appear by themselves", await visible(page, "6 USDC of 10 left today", 30_000) && await show(page, "Payments").then(() => true) && await page.getByRole("region", { name: "Payments" }).getByRole("listitem").getByText(/^Paid$/).first().waitFor().then(() => true, () => false));
  check("a refusal says why", await visible(page, "8 USDC is over the limit of 5 USDC per payment.") && await visible(page, "The policy does not approve that recipient."));
  const roles = predictRoles(84532, `0x${row.address}`), data = encodePolicyCall(1, encodeTransfer(84532, "USDC", shop, 1_000_000n)), salt = checkSalt("direct");
  await h.fork.send(attachAgentSignature(roles, data, salt, await agent.signTypedData(agentTypedData(84532, roles, data, salt))));
  for (let i = 0; i < 60 && !(await h.db.query("SELECT FROM transactions WHERE source = 'direct'")).rowCount; i++) await page.waitForTimeout(250);
  await page.reload();
  check("a payment made without Wally shows up and counts", await visible(page, "The agent did this without asking Wally first.", 30_000) && await show(page, "Rules").then(() => true) && await visible(page, "5 USDC of 10 left today", 30_000));
  await page.getByText("Stop the agent without Wally").click();
  check("shows what is needed to act without Wally", await visible(page, "Module to remove"));
  await shoot(page, "5-policy");
  await show(page, "Overview");
  const spent = page.getByRole("region", { name: "Paid out" });
  check("the overview adds up what was paid", await spent.getByText("5 USDC in the last 14 days").waitFor().then(() => true, () => false) && await spent.getByRole("row").last().innerText().then((t) => t.includes("5 USDC")));
  await page.getByRole("button", { name: "Switch to night" }).click();
  await page.reload();
  await visible(page, "Only owner, confirmed on-chain");
  check("the night theme is remembered", await page.getByRole("button", { name: "Switch to day" }).isVisible());
  await shoot(page, "17-night");
  await page.getByRole("button", { name: "Switch to day" }).click();
  await show(page, "Rules");

  // The owner connects the agent from the dashboard alone, with nothing but what is on screen.
  await press(page, "API keys and setup");
  check("the agent's page can be linked to", page.url().includes(`agent=${agentId}`) && await visible(page, "Connect your agent"));
  await page.getByLabel("Key name").fill("Laptop");
  await press(page, "Create key");
  await visible(page, "Copy this now");
  const settings = Object.fromEntries((await page.getByLabel("settings for the agent", { exact: true }).innerText()).trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)));
  const command = (await page.getByLabel("command to pay", { exact: true }).innerText()).trim();
  await shoot(page, "11-agent-key");
  check("the agent's page fits its window", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await press(page, "I have saved it");
  check("a key is shown once", !(await page.content()).includes(settings.WALLY_AGENT_KEY!) && await visible(page, "Never used"));
  const example = (args: string[], env = {}) => new Promise<{ code: number; out: string }>((done) => execFile("pnpm", args, { cwd: "../..", env: { ...process.env, AGENT_SIGNER_KEY: agentKey, ...settings, ...env } }, (e, out, err) => done({ code: e ? 1 : 0, out: out + err })));
  const checked = await example(["--filter", "@wally/example-agent", "check"]);
  check("the example agent connects with the settings shown", checked.code === 0 && checked.out.includes("5 of 10 daily"), checked.out);
  const paid = await example(command.split(" ").slice(1)), again = await example(command.split(" ").slice(1));
  check("the command shown makes a real payment", paid.code === 0 && paid.out.includes("Paid."), paid.out);
  const idOf = (out: string) => /txn_\w+/.exec(out)?.[0];
  check("running it again does not pay again", again.code === 0 && idOf(again.out) === idOf(paid.out), again.out);
  const refused = await example(["--filter", "@wally/example-agent", "pay", "--to", shop, "--amount", "8", "--key", "too-much-1"]);
  check("the example explains a refusal", refused.code === 1 && refused.out.includes("8 USDC is over the limit of 5 USDC per payment."), refused.out);
  await page.reload();
  check("the page says when a key was used", await visible(page, /^Last used/));
  await shoot(page, "12-agent");
  await press(page, "Revoke Laptop");
  await visible(page, "Revoked keys (1)");
  const locked = await example(["--filter", "@wally/example-agent", "check"]);
  check("a revoked key stops working", locked.code === 1 && locked.out.includes("unauthenticated"), locked.out);
  await page.goBack();
  check("the back button returns to the wallet", await visible(page, "Agent spending"));

  // The payment made without Wally raised an alert. Webhooks tell a program about the next one.
  const tab = (name: string | RegExp) => page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name }).click();
  await tab(/Monitoring/);
  check("the alert says what happened", await visible(page, "The agent paid without asking Wally") && await visible(page, "1 to look at"));
  check("the page says how Wally is running", await visible(page, /^Running$/) && await visible(page, "Up to date") && await visible(page, "Enough"));
  await shoot(page, "14-monitoring");
  await press(page, "Dismiss");
  check("an alert can be dismissed", await visible(page, "Nothing needs your attention."));
  await tab("Webhooks");
  await page.getByLabel("Web address").fill("https://192.168.1.1/hook");
  await press(page, "Add webhook");
  check("a private address is refused", await visible(page, "That address is not on the public internet."));
  await page.getByLabel("Web address").fill(receiver.url);
  await press(page, "Add webhook");
  await visible(page, "Copy this now");
  const hookSecret = (await page.getByLabel("webhook secret", { exact: true }).innerText()).trim().split("=")[1]!;
  await press(page, "I have saved it");
  check("the webhook's secret is shown once", /^whsec_/.test(hookSecret) && !(await page.content()).includes(hookSecret));
  await press(page, "Send a test");
  check("a test message arrives and the page says so", await visible(page, /^Delivered$/) && receiver.state.got[0]?.event.type === "webhook.test");
  receiver.state.answer = (res) => { res.statusCode = 503; res.end(); };
  await press(page, "Send a test");
  check("a failed message says why and when it is tried again", await visible(page, /The receiver answered with an error \(503\)\. Next try/));
  await h.ownerDb.query("UPDATE webhook_deliveries SET status = 'failed' WHERE status = 'pending'");
  receiver.state.answer = (res) => res.end();
  await page.reload();
  await shoot(page, "15-webhooks");
  await press(page, "Send again");
  await page.getByText(/^Failed$/).waitFor({ state: "detached", timeout: 15_000 });
  check("a failed message can be sent again", await page.getByText(/^Delivered$/).nth(1).waitFor().then(() => true, () => false));
  check("the webhooks page fits its window", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 375, height: 800 });
  check("the webhooks page fits a phone", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await tab(/Monitoring/);
  await visible(page, "How Wally is running");
  check("the monitoring page fits a phone", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shoot(page, "16-phone-monitoring");
  await page.setViewportSize({ width: 1280, height: 900 });
  await tab("Webhooks");
  await press(page, "Delete");
  await press(page, "Delete for good");
  check("a webhook can be deleted", await visible(page, "Tell me when"));
  await tab("Wallets");
  await show(page, "Rules");
  await visible(page, "Agent spending");

  // Trying a payment out, and finding one again.
  const tester = page.getByRole("region", { name: "Test a payment" });
  const tryOut = async (amount: string, answer: string) => {
    await tester.getByLabel("Test amount").fill(amount);
    await tester.getByRole("button", { name: "Check" }).click();
    return tester.getByText(answer).waitFor({ timeout: 15_000 }).then(() => true, () => false);
  };
  const stored = async () => (await h.db.query("SELECT FROM transactions")).rowCount;
  const storedBefore = await stored();
  check("a test says what would be paid", await tryOut("1", "Would be paid"));
  check("a test says what would be refused, and why", await tryOut("6", "Would be refused") && await tester.getByText("6 USDC is over the limit of 5 USDC per payment.").isVisible());
  check("a test stores nothing", await stored() === storedBefore);
  await show(page, "Payments");
  const history = page.getByRole("region", { name: "Payments" });
  const rows = async (n: number) => { for (let i = 0; i < 60; i++) { if (await history.locator("ol > li").count() === n) return true; await page.waitForTimeout(250); } return false; };
  check("the history shows every payment", await rows(5));
  await history.getByLabel("Show").selectOption({ label: "Rejected" });
  check("payments can be filtered", await rows(2));
  await history.getByLabel("Show").selectOption({ label: "All payments" });
  await history.getByLabel("Search payments").fill("hotel");
  await history.getByRole("button", { name: "Search" }).click();
  check("payments can be found by the recipient's name", await rows(4));
  await history.getByLabel("Search payments").fill("nobody");
  await history.getByRole("button", { name: "Search" }).click();
  check("a name that is not known says so", await visible(page, "No recipient has that name."));
  await history.getByLabel("Search payments").fill(idOf(paid.out)!);
  await history.getByRole("button", { name: "Search" }).click();
  check("a payment can be found by its ID", await rows(1));
  await history.getByText("Details").click();
  await shoot(page, "13-history");
  await history.getByLabel("Search payments").fill("");
  await history.getByRole("button", { name: "Search" }).click();
  await rows(5);

  await show(page, "Rules");
  // Hold the page in its waiting state. Six endpoints every three seconds is about twelve requests.
  const stopWaiting = await fakeReplies(page, "**/delegation", (body) => ({ ...body, ownerActions: [{ id: "act_x", kind: "revoke_agent", status: "submitted" }] }));
  await visible(page, "Removing access on Base Sepolia", 20_000);
  const start = requests.length;
  await page.waitForTimeout(6_000);
  check("waiting polls steadily and does not flood the API", requests.length - start >= 5 && requests.length - start <= 18, `${requests.length - start} requests in 6 seconds`);
  stopWaiting();

  // Changing a limit keeps what was spent.
  await page.getByRole("button", { name: "Change policy" }).click();
  check("the form starts from the current rules", await page.getByLabel("USDC each day").inputValue() === "10" && await page.getByLabel("Recipient 1 address").inputValue() === shop);
  await setLimits("5", "7");
  // A lying API: the same screen, but the transaction to sign allows far more.
  const forged = async (change: (p: Parameters<typeof encodeInstallPolicy>[0]) => void) => {
    const { rules } = (await as.as("GET", `/wallets/${walletId}/policies/2`)).body;
    const p = { chainId: 84532, safe: `0x${row.address}` as Hex, agent: agent.address, version: 2, policy: compilePolicy(84532, rules), allowances: await readAllowances(h.chain, 84532, `0x${row.address}`),
      removes: [{ kind: "policy" as const, agent: agent.address, roleNumber: 1 }], rolesDeployed: true, moduleEnabled: true };
    change(p);
    const { value, safeTxGas, baseGas, gasPrice, nonce, ...rest } = encodeInstallPolicy(p, 1n);
    return { ...rest, value: `${value}`, safeTxGas: `${safeTxGas}`, baseGas: `${baseGas}`, gasPrice: `${gasPrice}`, nonce: `${nonce}` };
  };
  let lie: Awaited<ReturnType<typeof forged>> | null = null;
  const stopLying = await fakeReplies(page, "**/prepare", (body) => ({ ...body, ...(lie && { safeTx: lie }) }));
  await press(page, "Review policy");
  check("the review says what was already spent still counts", await visible(page, "What was already spent still counts: 1 of 7 USDC is left today"));
  const unsignable = () => page.getByRole("button", { name: /Sign with/ }).count().then((n) => n === 0);
  lie = await forged((p) => { p.policy.tokens[0]!.limits.daily = 24_000_000n; });
  await page.reload();
  check("a transaction with other limits than shown is refused", await visible(page, "does not match what you asked for") && await unsignable());
  lie = await forged((p) => { p.allowances = Object.fromEntries(Object.entries(p.allowances).map(([k, a]) => [k, { ...a, balance: a.maxRefill }])); });
  await page.reload();
  check("a transaction that forgets what was spent is refused", await visible(page, "it does not match this wallet's budgets") && await unsignable());
  stopLying();
  await page.reload();
  await press(page, "Sign with Test Wallet");
  check("the new version is in force and the old one is kept", await visible(page, "1 USDC of 7 left today", 30_000) && await visible(page, "Version history (2)"));
  await page.getByText("Version history (2)").click();
  check("the replaced version can be read", await visible(page, "Replaced"));

  await press(page, "Switch off spending");
  await visible(page, "Review switching off spending");
  check("the page says what is not stopped yet", await visible(page, "the agent could still pay on its own, within its limits"));
  // The signature must come from the owner, even if the browser is signed in.
  const real = human.key;
  human.key = account();
  await press(page, "Sign with Test Wallet");
  check("another account in the wallet app is refused", await visible(page, "using a different account"));
  human.key = real;
  await page.reload();
  check("a request survives a reload", await visible(page, "Review switching off spending"));
  await press(page, "Sign with Test Wallet");
  check("spending is switched off", await visible(page, "This agent cannot spend.", 30_000));
  await press(page, "Remove agent");
  check("a switched-off agent is removed without another signature", await visible(page, "Choose an agent and what it may spend", 30_000));
  check("only the expected wallet requests were made", human.asked.every((m) => ["eth_requestAccounts", "eth_chainId", "personal_sign", "eth_signTypedData_v4"].includes(m)), [...new Set(human.asked)]);

  // A lying API: the transaction to sign secretly makes someone else an owner.
  await page.getByRole("combobox", { name: "Which agent" }).selectOption({ label: "Trip planner" });
  await setLimits("5", "7");
  await page.getByLabel("Recipient 1 address").fill(shop);
  const stopTampering = await fakeReplies(page, "**/prepare", (body) => ({
    ...body, safeTx: { ...body.safeTx as object, to: `0x${row.address}`, operation: 0, data: `0x0d582f13${"0".repeat(24)}${agent.address.slice(2)}${"0".repeat(63)}1` },
  }));
  await press(page, "Review policy");
  check("a tampered transaction is refused, with nothing to sign", await visible(page, "Refusing to describe this transaction") && await unsignable());
  stopTampering();
  await press(page, "Cancel");
  await visible(page, "Choose an agent and what it may spend");

  // Approvals. The agent pays small amounts alone and asks for the rest.
  const weth = "0x4200000000000000000000000000000000000006";
  await page.getByRole("combobox", { name: "Which agent" }).selectOption({ label: "Trip planner" });
  await setLimits("8", "20");
  await page.getByLabel("Recipient 1 name").fill("Hotel supplier");
  await page.getByLabel("Recipient 1 address").fill(shop);
  await page.getByLabel("Ask me above a smaller amount of USDC").check();
  await page.getByLabel("USDC each payment without asking").fill("9");
  await page.getByLabel("USDC each day without asking").fill("9");
  await press(page, "Add a contract");
  await page.getByLabel("Contract 1 name").fill("Wrapped ETH");
  await page.getByLabel("Contract 1 address").fill(weth);
  await page.getByLabel("Contract 1 methods").fill("withdraw(uint256)");
  check("a new contract asks the owner every time unless they say otherwise", await page.getByLabel("Ask me every time the agent calls contract 1").isChecked());
  await press(page, "Review policy");
  check("a mistake in what the agent may pay alone is marked", await visible(page, /^This must .*\.$/));
  await page.getByLabel("USDC each payment without asking").fill("5");
  await page.getByLabel("USDC each day without asking").fill("6");
  await press(page, "Review policy");
  check("the review shows what needs approval", await visible(page, "Without asking you: up to 5 USDC a payment and 6 USDC a day.") && await visible(page, "Asks you every time"));
  await shoot(page, "8-approval-policy");
  await press(page, "Sign with Test Wallet");
  check("the policy with approvals is in force", await visible(page, "of 6 left today without asking you", 30_000) && await show(page, "Approvals").then(() => true) && await visible(page, "Nothing is waiting for you."));

  const ask = async (json: object) => (await spender.request(walletId, json)).body.approvalId as string;
  const state = async (id: string) => (await as.as("GET", `/approvals/${id}`)).body.status as string;
  const first = await ask({ ...pay("8"), reason: "Two nights in Lisbon" });
  await page.reload();
  const section = page.getByRole("region", { name: "Your approval" });
  const shown = async (...texts: (string | RegExp)[]) => (await Promise.all(texts.map((t) => section.getByText(t).first().waitFor({ timeout: 15_000 }).then(() => true, () => false)))).every(Boolean);
  check("a request shows every detail", await shown("8 USDC", "Hotel supplier", shop, "Trip planner", agent.address, "8 USDC is over the 5 USDC per payment that the agent may pay without approval.", "Waits until", "Version 4"));
  check("the agent's words are marked as unchecked", await shown("Two nights in Lisbon", "The agent's own words. Wally has not checked them."));
  check("the wallet list says that a wallet asks", await visible(page, "Asks you"));
  check("there is no way to approve everything", await page.getByRole("button", { name: /\ball\b/i }).count() === 0);

  // A lying API: the request on screen, but another transaction to sign.
  const approvalLies: [string, (t: Parameters<typeof encodeApproval>[0]) => void][] = [
    ["another recipient", (t) => { t.call = encodeTransfer(84532, "USDC", agent.address, 8_000_000n); }], ["another amount", (t) => { t.call = encodeTransfer(84532, "USDC", shop, 7_000_000n); }],
    ["another request", (t) => { t.request = approvalKey("apr_other"); }], ["another agent", (t) => { t.agent = shop; }], ["a later deadline", (t) => { t.deadline += 7200; }],
  ];
  let swap: Record<string, unknown> | null = null;
  const stopSwap = await fakeReplies(page, "**/approvals/*/prepare", (body) => ({ ...body, ...(swap && { safeTx: swap }) }));
  const nonce = Number(await h.fork.client.readContract({ address: `0x${row.address}`, abi: parseAbi(["function nonce() view returns (uint256)"]), functionName: "nonce" }));
  for (const [what, change] of approvalLies) {
    const terms = { chainId: 84532, safe: `0x${row.address}` as Hex, agent: agent.address, version: 4, request: approvalKey(first), deadline: Math.floor(Date.now() / 1000) + 1500, call: encodeTransfer(84532, "USDC", shop, 8_000_000n) };
    change(terms);
    swap = Object.fromEntries(Object.entries(encodeApproval(terms, BigInt(nonce))).map(([k, v]) => [k, typeof v === "bigint" ? `${v}` : v]));
    // Without a reload each time, because reloading this fast runs into the API's rate limit.
    const prepared = page.waitForResponse("**/approvals/*/prepare");
    await section.getByRole("button", { name: /^(Review and approve|Try again)$/ }).click();
    await prepared;
    check(`${what} than the one on screen is refused`, await shown("does not match the request you are looking at") && await page.getByRole("button", { name: /sign with/i }).count() === 0);
  }
  stopSwap();
  await section.getByRole("button", { name: "Try again" }).click();
  check("the review shows the limits before and after", await shown(/20 of 20 USDC now|\d+ of 20 USDC now/, /USDC afterwards/));
  const { rows: [prepared] } = await h.db.query("SELECT encode(safe_tx_hash, 'hex') AS hash FROM owner_actions WHERE approval_id = $1", [first]);
  check("the review shows the Safe transaction hash", await shown(`0x${prepared.hash}`));
  await shoot(page, "9-approval");
  human.reject = true;
  await section.getByRole("button", { name: /Approve and sign/ }).click();
  check("declining in the wallet app approves nothing", await shown("You declined the request") && await state(first) === "PENDING");
  human.reject = false;
  const moneyBefore = await h.fork.client.readContract({ address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), functionName: "balanceOf", args: [shop] });
  await section.getByRole("button", { name: /Approve and sign/ }).click();
  await section.getByText(/^Done$/).first().waitFor({ timeout: 30_000 });
  const moneyAfter = await h.fork.client.readContract({ address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), functionName: "balanceOf", args: [shop] });
  check("an approved payment pays once", moneyAfter - moneyBefore === 8_000_000n && await state(first) === "EXECUTED");

  await pace();
  const second = await ask({ type: "call", to: weth, data: encodeFunctionData({ abi: parseAbi(["function withdraw(uint256)"]), args: [42n] }) });
  await page.reload();
  check("a contract call shows its method, values and raw data", await shown("Wrapped ETH", weth, "withdraw(uint256)", "42", "Calls to that contract need the owner's approval."));
  await section.getByText("Raw data").first().click();
  check("the raw data is shown in full", await shown(/^0x2e1a7d4d0{62}2a$/));
  await section.getByRole("button", { name: "Reject" }).click();
  check("a rejected request says so and cannot be approved", await shown("Rejected by you") && await state(second) === "REJECTED" && await section.getByRole("button", { name: "Review and approve" }).count() === 0);

  await pace();
  const third = await ask(pay("6"));
  await page.reload();
  await section.getByRole("button", { name: "Review and approve" }).waitFor();
  await h.ownerDb.query("UPDATE approvals SET expires_at = now() WHERE id = $1", [third]);
  await section.getByRole("button", { name: "Review and approve" }).click();
  check("an expired request cannot be approved", await shown("This request was not decided in time.") && await page.getByRole("button", { name: /sign with/i }).count() === 0);
  await page.reload();
  check("an expired request says so", await shown(/^Expired$/, "Nobody decided in time."));
  await ask({ ...pay("5.5"), reason: "Airport transfer" });
  const small = await openAs(human, { width: 375, height: 800 });
  await small.page.goto(`${URL}/app`);
  await press(small.page, "Test Wallet");
  check("the overview says what the agent asks for", await visible(small.page, "Trip planner asks to pay 5.5 USDC"));
  await small.page.getByRole("button", { name: "Review", exact: true }).click();
  await press(small.page, "Review and approve");
  await visible(small.page, "Safe transaction hash");
  check("an approval fits a phone", await small.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shoot(small.page, "10-phone-approval");
  await small.context.close();

  await as.publish(walletId, agentId, { tokens: [{ token: "USDC", perPayment: "5", daily: "10", weekly: null, monthly: null }, { token: "EURC", perPayment: "20", daily: "40", weekly: "100", monthly: "300" }], recipients: [{ address: shop, label: "Hotel supplier" }], contracts: [], expiresAt: new Date(Date.now() + 9 * 86_400_000).toISOString() });

  await pace();
  // A lying API: another address in place of the wallet's.
  const stopSwapping = await fakeReplies(page, "**/wallets?limit=100", (body) => ({ ...body, data: (body.data as object[]).map((w) => ({ ...w, address: agent.address })) }));
  await page.reload();
  check("a swapped wallet address is caught", await visible(page, "does not match its owner"));
  stopSwapping();

  h.rpc.fault = "down";
  await page.goto(`${URL}/app`);
  check("an API without chain access does not hide the balance the browser reads itself", await visible(page, "Read from Base Sepolia by your browser"));
  h.rpc.fault = "none";
  const unexpected = errors.filter((e) => !/status of (4\d\d|503)/.test(e));
  check("no script errors", unexpected.length === 0, unexpected);

  const phone = await openAs(human, { width: 375, height: 800 });
  await phone.page.goto(`${URL}/app`);
  await press(phone.page, "Test Wallet");
  await visible(phone.page, "Only owner, confirmed on-chain");
  await visible(phone.page, "of 40 left today");
  check("fits a phone", await phone.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shoot(phone.page, "6-phone");
  await show(phone.page, "Rules");
  await press(phone.page, "Change policy");
  check("the form fits a phone", await phone.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shoot(phone.page, "7-phone-form");
  await phone.page.getByRole("button", { name: "Agents" }).click();
  await visible(phone.page, "Connect your agent");
  check("the agent's page fits a phone", await phone.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shoot(phone.page, "14-phone-agent");
  await phone.page.getByRole("button", { name: "Sign out" }).click();
  check("signed out", await visible(phone.page, "Sign in with your wallet app"));
} catch (error) {
  failures++;
  console.error(error);
  for (const [i, p] of browser.contexts().flatMap((c) => c.pages()).entries()) await shoot(p, `failed-${i}`);
} finally {
  await Promise.all(browser.contexts().flatMap((c) => c.pages()).map((p) => p.unrouteAll({ behavior: "ignoreErrors" })));
  await browser.close();
  web.kill();
  await worker.stop();
  receiver.stop();
  server.close();
  await h.stop();
}
console.log(failures ? `${failures} FAILED` : "All browser checks passed");
process.exit(failures ? 1 : 0);
