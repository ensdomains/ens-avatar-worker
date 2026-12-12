import { describe, expect, test } from "vitest";
import { decodeFunctionData, parseAbi, toHex, zeroAddress } from "viem";
import { namehash, packetToBytes } from "viem/ens";
import { encodeSetText, getTrustedResolverKind, recordRefusalMessage } from "@/utils/record-permission";

const MAINNET_PERMISSIONED_IMPL = "0x565b0F456a04Ac9b48758190e90030623Cff57C5";
const MAINNET_PUBLIC_RESOLVER = "0xF29100983E058B709F3D539b0c765937B804AC15";
const PROXY = "0x7777777777777777777777777777777777777777";
const SIGNER = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";

describe("getTrustedResolverKind", () => {
  test("trusts a proxy of the chain's PermissionedResolver implementation at any offset", () => {
    for (const offset of [0n, 1n]) {
      expect(getTrustedResolverKind({
        chainId: 1, resolver: PROXY, offset, implementation: MAINNET_PERMISSIONED_IMPL,
      })).toBe("permissioned");
    }
  });

  test("trusts a known v1 public resolver only when it is set on the name itself", () => {
    expect(getTrustedResolverKind({ chainId: 1, resolver: MAINNET_PUBLIC_RESOLVER, offset: 0n, implementation: null }))
      .toBe("public");
    expect(getTrustedResolverKind({ chainId: 1, resolver: MAINNET_PUBLIC_RESOLVER, offset: 1n, implementation: null }))
      .toBeNull();
  });

  test.each([
    ["an unverified resolver", { chainId: 1, resolver: PROXY, offset: 0n, implementation: null }],
    ["another implementation", { chainId: 1, resolver: PROXY, offset: 0n, implementation: "0x3333333333333333333333333333333333333333" }],
    ["the zero address", { chainId: 1, resolver: zeroAddress, offset: 0n, implementation: MAINNET_PERMISSIONED_IMPL }],
    ["another chain's resolver", { chainId: 11155111, resolver: MAINNET_PUBLIC_RESOLVER, offset: 0n, implementation: MAINNET_PERMISSIONED_IMPL }],
    ["an unsupported chain", { chainId: 5, resolver: MAINNET_PUBLIC_RESOLVER, offset: 0n, implementation: MAINNET_PERMISSIONED_IMPL }],
  ] as const)("does not trust %s", (_label, input) => {
    expect(getTrustedResolverKind(input)).toBeNull();
  });
});

describe("encodeSetText", () => {
  test("encodes the DNS-encoded name for a PermissionedResolver and the node for a v1 resolver", () => {
    const permissioned = decodeFunctionData({
      abi: parseAbi(["function setText(bytes name, string key, string value)"]),
      data: encodeSetText({ kind: "permissioned", name: "alice.eth", key: "header", value: "https://euc.li/alice.eth/h" }),
    });
    expect(permissioned.args).toEqual([toHex(packetToBytes("alice.eth")), "header", "https://euc.li/alice.eth/h"]);
    const v1 = decodeFunctionData({
      abi: parseAbi(["function setText(bytes32 node, string key, string value)"]),
      data: encodeSetText({ kind: "public", name: "alice.eth", key: "avatar", value: "https://euc.li/alice.eth" }),
    });
    expect(v1.args).toEqual([namehash("alice.eth"), "avatar", "https://euc.li/alice.eth"]);
  });
});

describe("recordRefusalMessage", () => {
  test("names the check that failed", () => {
    const base = { name: "alice.eth", signer: SIGNER, key: "avatar" } as const;
    expect(recordRefusalMessage({ ...base, permission: { allowed: false, reason: "unsupported-resolver" } }))
      .toBe(`Address ${SIGNER} is not the owner of alice.eth`);
    expect(recordRefusalMessage({ ...base, permission: { allowed: false, reason: "refused", resolver: PROXY } }))
      .toBe(`Address ${SIGNER} is not the owner of alice.eth and cannot set its avatar record on resolver ${PROXY}`);
    expect(recordRefusalMessage({ ...base, permission: { allowed: false, reason: "unavailable" } }))
      .toBe(`Address ${SIGNER} is not the owner of alice.eth, and its avatar record permission could not be checked`);
  });
});
