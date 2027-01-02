import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { isFromWally } from "../../../examples/webhook-receiver/src/verify";
import { isPublicAddress, resolve } from "../src/public-address";
import { decryptSecret, encryptSecret, post, signPayload } from "../src/webhooks";

describe("where a webhook may lead", () => {
  test("only to the public internet", () => {
    for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450::1"]) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of [
      "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "127.9.9.9", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "2001::1", "2001:db8::1", "2002:7f00:1::", "not an address", "",
    ]) expect(isPublicAddress(ip), ip).toBe(false);
  });

  test("numbers written in unusual ways are still recognised", async () => {
    for (const url of ["https://127.0.0.1", "https://2130706433", "https://0x7f.1", "https://0177.0.0.1", "https://[::1]", "https://[::ffff:169.254.169.254]", "https://localhost"]) {
      await expect(resolve(new URL(url).hostname), url).rejects.toThrow("address_not_allowed");
      await expect(post(url, "{}", {}), url).rejects.toThrow("address_not_allowed");
    }
  });
});

test("a stored secret opens only with its key and for its webhook", () => {
  const key = Buffer.alloc(32, 1), stored = encryptSecret(key, "whk_a", "whsec_x");
  expect(stored.toString("latin1")).not.toContain("whsec_x");
  expect(decryptSecret(key, "whk_a", stored)).toBe("whsec_x");
  expect(() => decryptSecret(key, "whk_b", stored)).toThrow();
  expect(() => decryptSecret(Buffer.alloc(32, 2), "whk_a", stored)).toThrow();
});

test("the signature is the one the API describes", () => {
  expect(signPayload("whsec_x", 1700000000, "{}")).toBe(`t=1700000000,v1=${createHmac("sha256", "whsec_x").update("1700000000.{}").digest("hex")}`);
});

test("the example receiver accepts a real message and nothing else", () => {
  const now = 1700000000, body = '{"id":"evt_1"}', header = signPayload("whsec_x", now, body);
  expect(isFromWally("whsec_x", header, body, now + 299)).toBe(true);
  expect(isFromWally("whsec_x", header, body, now + 301)).toBe(false);
  expect(isFromWally("whsec_x", header, `${body} `, now)).toBe(false);
  expect(isFromWally("whsec_y", header, body, now)).toBe(false);
  expect(isFromWally("whsec_x", header.replace(`t=${now}`, `t=${now + 10}`), body, now)).toBe(false);
  for (const bad of [undefined, "", "t=1", header.slice(0, -1)]) expect(isFromWally("whsec_x", bad, body, now)).toBe(false);
});
