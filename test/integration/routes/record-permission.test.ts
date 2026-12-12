import { env } from "cloudflare:test";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  Address,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  createPublicClient,
  custom,
  decodeFunctionData,
  ExecutionRevertedError,
  Hex,
  parseAbi,
  sha256,
  toHex,
  zeroAddress,
} from "viem";
import { call, readContract } from "viem/actions";
import { privateKeyToAccount } from "viem/accounts";
import { namehash, packetToBytes } from "viem/ens";
import { typedDataParameters } from "@/utils/eth";
import app from "@/index";

const PERMISSIONED_RESOLVER_IMPL = "0x2d686e0a740e7bae291e2ebb342f0222a1ccfe9c";
const PUBLIC_RESOLVER = "0x8FADE66B79cC9f707aB26799354482EB93a5B7dD";
const V1_FORWARDER = "0x551480F1492C616526BaDad2C84AE3E13524C9f6";
const RESOLVER_PROXY = "0x7777777777777777777777777777777777777777";
const SIGNER_HCA = "0x9999999999999999999999999999999999999999";
const HCA_IMPLEMENTATION = "0x33A32aecf5309Da11d03bf21478e6B7c41D9F75e";

const state = vi.hoisted(() => ({
  nameOwner: "0x2222222222222222222222222222222222222222" as Address,
  resolver: "0x7777777777777777777777777777777777777777" as Address,
  offset: 0n,
  implementation: "0x2d686e0a740e7bae291e2ebb342f0222a1ccfe9c" as Address,
  writers: new Set<string>(),
  v1RegistryResolver: "0x0000000000000000000000000000000000000000" as Address,
  hcaDeployed: false,
  hcaOwner: "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A" as Address,
  hcaLookupFailure: false,
  resolverRpcFailure: false,
  verifierRpcFailure: false,
  callRpcFailure: false,
}));

vi.mock("@/utils/owner", () => ({
  getOwnerAndAvailable: vi.fn(async () => ({ owner: state.nameOwner, available: false })),
}));
vi.mock("viem/actions", async original => ({
  ...await original<typeof import("viem/actions")>(),
  readContract: vi.fn(),
  call: vi.fn(),
}));
vi.mock("@/utils/chains", async (original) => {
  const actual = await original<typeof import("@/utils/chains")>();
  const { createMiddleware } = await import("hono/factory");
  return {
    ...actual,
    clientMiddleware: createMiddleware(async (c, next) => {
      c.set("client", createPublicClient({
        chain: c.var.chain,
        transport: custom({ request: async () => { throw new Error("Unexpected RPC"); } }),
      }));
      await next();
    }),
  };
});

const signer = privateKeyToAccount(`0x${"11".repeat(32)}`);
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const verifierAbi = parseAbi(["function verifyContract(address proxy) view returns (address)"]);
const setTextAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function setText(bytes32 node, string key, string value)",
]);
const imageUrl = (kind: "avatar" | "header", name = "alice.eth") =>
  `https://avatar-upload.test/sepolia/${name}${kind === "header" ? "/h" : ""}`;

const upload = async (kind: "avatar" | "header", name = "alice.eth") => {
  const expiry = (Date.now() + 60_000).toString();
  const sig = await signer.signTypedData({
    ...typedDataParameters,
    message: { upload: kind, expiry, name, hash: sha256(jpeg).slice(2) },
  });
  return app.fetch(new Request(imageUrl(kind, name), {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      expiry, sig, unverifiedAddress: signer.address,
      dataURL: `data:image/jpeg;base64,${btoa(String.fromCharCode(...jpeg))}`,
    }),
  }), env);
};

const setTextCalls = () => vi.mocked(call).mock.calls.map(([, parameters]) => {
  const { args } = decodeFunctionData({ abi: setTextAbi, data: parameters.data as Hex });
  return { caller: parameters.account, to: parameters.to, target: args[0], key: args[1] };
});
const resolverReads = () => vi.mocked(readContract).mock.calls
  .filter(([, { functionName }]) => functionName === "findResolver");
const notOwner = `Address ${signer.address} is not the owner of alice.eth`;

beforeEach(async () => {
  Object.assign(state, {
    nameOwner: "0x2222222222222222222222222222222222222222",
    resolver: RESOLVER_PROXY,
    offset: 0n,
    implementation: PERMISSIONED_RESOLVER_IMPL,
    writers: new Set<string>(),
    v1RegistryResolver: zeroAddress,
    hcaDeployed: false,
    hcaOwner: signer.address,
    hcaLookupFailure: false,
    resolverRpcFailure: false,
    verifierRpcFailure: false,
    callRpcFailure: false,
  });
  vi.mocked(readContract).mockReset();
  vi.mocked(readContract).mockImplementation(async (_client, parameters) => {
    switch (parameters.functionName) {
      case "findResolver":
        if (state.resolverRpcFailure) throw new Error("Unavailable");
        return [state.resolver, namehash("alice.eth"), state.offset];
      case "resolver": return state.v1RegistryResolver;
      case "verifyContract": {
        const [proxy] = parameters.args as [Address];
        if (proxy === SIGNER_HCA) return HCA_IMPLEMENTATION;
        if (state.verifierRpcFailure) throw new Error("Unavailable");
        if (proxy === RESOLVER_PROXY) return state.implementation;
        throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({
          abi: verifierAbi, functionName: "verifyContract",
        }), { abi: verifierAbi, functionName: "verifyContract", args: parameters.args });
      }
      case "deploymentSalt":
        if (state.hcaLookupFailure) throw new Error("Unavailable");
        return 7n;
      case "predictProxyAddress": return SIGNER_HCA;
      case "authorizedOwnerOf":
        return state.hcaDeployed && parameters.args?.[0] === SIGNER_HCA ? state.hcaOwner : zeroAddress;
      case "owner": return state.hcaOwner;
      case "accountId": return "ens-standalone-hca.1.1.0";
      default: throw new Error(`Unexpected contract call ${parameters.functionName}`);
    }
  });
  vi.mocked(call).mockReset();
  vi.mocked(call).mockImplementation(async (_client, parameters) => {
    if (state.callRpcFailure) throw new Error("Unavailable");
    const { args } = decodeFunctionData({ abi: setTextAbi, data: parameters.data as Hex });
    const writable = state.resolver === V1_FORWARDER ? state.v1RegistryResolver : state.resolver;
    if (parameters.to === writable && state.writers.has(`${parameters.account}:${args[1]}`)) return { data: undefined };
    throw new ExecutionRevertedError();
  });
  for (const bucket of [env.AVATAR_BUCKET, env.HEADER_BUCKET]) {
    const { objects } = await bucket.list();
    await bucket.delete(objects.map(object => object.key));
  }
});

describe("uploads by wallets that can set the image record", () => {
  test.each(["avatar", "header"] as const)("accepts a %s upload the name's PermissionedResolver would let the signer set", async (kind) => {
    state.writers.add(`${signer.address}:${kind}`);
    const response = await upload(kind);
    expect(response.status).toBe(200);
    expect(setTextCalls()).toEqual([{
      caller: signer.address, to: RESOLVER_PROXY, target: toHex(packetToBytes("alice.eth")), key: kind,
    }]);
    const bucket = kind === "avatar" ? env.AVATAR_BUCKET : env.HEADER_BUCKET;
    expect(await bucket.head("sepolia/registered/alice.eth")).not.toBeNull();
  });

  test.each([
    ["header", "avatar"],
    ["avatar", "header"],
  ] as const)("a wallet that can set only %s is refused a %s upload", async (allowed, refused) => {
    state.writers.add(`${signer.address}:${allowed}`);
    expect((await upload(allowed)).status).toBe(200);
    const response = await upload(refused);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(`${notOwner} and cannot set its ${refused} record on resolver ${RESOLVER_PROXY}`);
  });

  test.each(["avatar", "header"] as const)("accepts a %s upload from an approved wallet on an unmigrated v1 name's public resolver", async (kind) => {
    Object.assign(state, { resolver: V1_FORWARDER, offset: 2n, v1RegistryResolver: PUBLIC_RESOLVER });
    state.writers.add(`${signer.address}:${kind}`);
    expect((await upload(kind)).status).toBe(200);
    expect(setTextCalls()).toEqual([{
      caller: signer.address, to: PUBLIC_RESOLVER, target: namehash("alice.eth"), key: kind,
    }]);
  });

  test("refuses an unrelated wallet on an unmigrated v1 name's public resolver", async () => {
    Object.assign(state, { resolver: V1_FORWARDER, v1RegistryResolver: PUBLIC_RESOLVER });
    const response = await upload("avatar");
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(`${notOwner} and cannot set its avatar record on resolver ${PUBLIC_RESOLVER}`);
  });

  test("accepts an approved wallet when a v2 name points at a known v1 public resolver", async () => {
    state.resolver = PUBLIC_RESOLVER;
    state.writers.add(`${signer.address}:avatar`);
    expect((await upload("avatar")).status).toBe(200);
    expect(setTextCalls().map(({ to }) => to)).toEqual([PUBLIC_RESOLVER]);
  });

  test("accepts an upload when the signer's certified HCA can set the record", async () => {
    state.hcaDeployed = true;
    state.writers.add(`${SIGNER_HCA}:avatar`);
    expect((await upload("avatar")).status).toBe(200);
    expect(setTextCalls().map(({ caller }) => caller)).toEqual([signer.address, SIGNER_HCA]);
  });

  test("does not try an HCA the factory has not certified for the signer", async () => {
    state.writers.add(`${SIGNER_HCA}:avatar`);
    expect((await upload("avatar")).status).toBe(403);
    expect(setTextCalls().map(({ caller }) => caller)).toEqual([signer.address]);
  });

  test("refuses when the signer's certified HCA cannot set the record either", async () => {
    state.hcaDeployed = true;
    const response = await upload("avatar");
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(`${notOwner} and cannot set its avatar record on resolver ${RESOLVER_PROXY}`);
    expect(setTextCalls().map(({ caller }) => caller)).toEqual([signer.address, SIGNER_HCA]);
  });

  test.each([
    ["is certified for another owner", () => { Object.assign(state, { hcaDeployed: true, hcaOwner: "0x4444444444444444444444444444444444444444" }); }],
    ["cannot be looked up", () => { Object.assign(state, { hcaDeployed: true, hcaLookupFailure: true }); }],
  ])("does not try the predicted HCA when it %s", async (_label, arrange) => {
    arrange();
    state.writers.add(`${SIGNER_HCA}:avatar`);
    const response = await upload("avatar");
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(`${notOwner} and cannot set its avatar record on resolver ${RESOLVER_PROXY}`);
    expect(setTextCalls().map(({ caller }) => caller)).toEqual([signer.address]);
  });

  test.each(["avatar", "header"] as const)("keeps the %s owner path without reading the resolver", async (kind) => {
    state.nameOwner = signer.address;
    expect((await upload(kind)).status).toBe(200);
    expect(resolverReads()).toHaveLength(0);
  });

  test.each([
    ["an unverified contract", () => { state.resolver = "0x8888888888888888888888888888888888888888"; }],
    ["a resolver proxy of another implementation", () => { state.implementation = "0x3333333333333333333333333333333333333333"; }],
    ["no resolver", () => { state.resolver = zeroAddress; }],
    ["a v1 public resolver inherited from a parent", () => { Object.assign(state, { resolver: PUBLIC_RESOLVER, offset: 1n }); }],
    ["an unmigrated v1 name with no resolver", () => { state.resolver = V1_FORWARDER; }],
    ["an unmigrated v1 name with a custom resolver", () => {
      Object.assign(state, { resolver: V1_FORWARDER, v1RegistryResolver: "0x8888888888888888888888888888888888888888" });
    }],
  ])("falls back to the owner check for %s", async (_label, arrange) => {
    arrange();
    state.writers.add(`${signer.address}:avatar`);
    const response = await upload("avatar");
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(notOwner);
    expect(call).not.toHaveBeenCalled();
  });

  test.each([
    ["the resolver cannot be found", () => { state.resolverRpcFailure = true; }],
    ["the resolver cannot be verified", () => { state.verifierRpcFailure = true; }],
    ["the setText dry run fails without a revert", () => { state.callRpcFailure = true; }],
  ])("refuses with a distinct message when %s", async (_label, arrange) => {
    arrange();
    state.writers.add(`${signer.address}:header`);
    const response = await upload("header");
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(`${notOwner}, and its header record permission could not be checked`);
  });
});
