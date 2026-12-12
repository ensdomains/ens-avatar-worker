import {
  Address,
  BaseError,
  Client,
  ContractFunctionRevertedError,
  encodeFunctionData,
  ExecutionRevertedError,
  getAddress,
  Hex,
  isAddressEqual,
  parseAbi,
  RawContractError,
  toHex,
  zeroAddress,
} from "viem";
import { call, readContract } from "viem/actions";
import { namehash, packetToBytes } from "viem/ens";
import type { EnsPublicClient } from "./chains";
import { getSupportedHca } from "./hca";

export type ImageRecordKey = "avatar" | "header";

type ResolverKind = "permissioned" | "public";

// contracts-v2 deployments (Sepolia: the 2026-12-07 redeploy). Public resolvers
// are the v1 generations with text records from ens-apps' knownResolvers list.
const deployments: Record<number, {
  universalResolver: Address;
  v1ForwardingResolver: Address;
  verifiableFactory: Address;
  permissionedResolverImpl: Address;
  publicResolvers: readonly Address[];
}> = {
  1: {
    universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
    v1ForwardingResolver: "0x394D8EB4a4fDF599384DeAb25F31d111d755c398",
    verifiableFactory: "0x77510ba162dfeA3d8989E3f0928a691B345730D2",
    permissionedResolverImpl: "0x565b0F456a04Ac9b48758190e90030623Cff57C5",
    publicResolvers: [
      "0xF29100983E058B709F3D539b0c765937B804AC15",
      "0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63",
      "0x4976fb03C32e5B8cfe2b6cCB31c09Ba78EBaBa41",
      "0xDaaF96c344f63131acadD0Ea35170E7892d3dfBA",
      "0x226159d592E2b063810a10Ebf6dcbADA94Ed68b8",
    ],
  },
  11155111: {
    universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
    v1ForwardingResolver: "0x551480F1492C616526BaDad2C84AE3E13524C9f6",
    verifiableFactory: "0x85dd30ad2F0aB38a1e30512Ca086F2b64c37Ec2e",
    permissionedResolverImpl: "0x2D686e0a740E7bAE291e2eBb342f0222a1cCFE9c",
    publicResolvers: [
      "0xE99638b40E4Fff0129D56f03b55b6bbC4BBE49b5",
      "0x8948458626811dd0c23EB25Cc74291247077cC51",
      "0x8FADE66B79cC9f707aB26799354482EB93a5B7dD",
      "0x0CeEC524b2807841739D3B5E161F5bf1430FFA48",
    ],
  },
};

const V1_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";

const abi = parseAbi([
  "function resolver(bytes32 node) view returns (address)",
  "function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 offset)",
  "function verifyContract(address proxy) view returns (address implementation)",
]);
const permissionedSetTextAbi = parseAbi(["function setText(bytes name, string key, string value)"]);
const publicSetTextAbi = parseAbi(["function setText(bytes32 node, string key, string value)"]);

export type RecordPermission =
  | { allowed: true; resolver: Address; caller: Address }
  | { allowed: false; reason: "unsupported-resolver" }
  | { allowed: false; reason: "refused"; resolver: Address }
  | { allowed: false; reason: "unavailable" };

/**
 * Which kind of resolver this is, if the worker trusts its setText to enforce
 * permissions. A dry run against anything else proves nothing: a codeless
 * address or a permissive contract would let any wallet "set" the record.
 */
export const getTrustedResolverKind = ({
  chainId,
  resolver,
  offset,
  implementation,
}: {
  chainId: number;
  resolver: Address;
  offset: bigint;
  implementation: Address | null;
}): ResolverKind | null => {
  const deployment = deployments[chainId];
  if (!deployment || isAddressEqual(resolver, zeroAddress)) return null;
  // A v1 resolver found on an ancestor does not answer for this name.
  if (offset === 0n && deployment.publicResolvers.some(known => isAddressEqual(known, resolver))) return "public";
  return implementation && isAddressEqual(implementation, deployment.permissionedResolverImpl)
    ? "permissioned"
    : null;
};

const isPublicResolver = (chainId: number, resolver: Address) =>
  deployments[chainId]?.publicResolvers.some(known => isAddressEqual(known, resolver)) ?? false;

export const encodeSetText = ({ kind, name, key, value }: {
  kind: ResolverKind;
  name: string;
  key: ImageRecordKey;
  value: string;
}): Hex => kind === "permissioned"
  ? encodeFunctionData({ abi: permissionedSetTextAbi, args: [toHex(packetToBytes(name)), key, value] })
  : encodeFunctionData({ abi: publicSetTextAbi, args: [namehash(name), key, value] });

export const recordRefusalMessage = ({ name, signer, key, permission }: {
  name: string;
  signer: Address;
  key: ImageRecordKey;
  permission: Exclude<RecordPermission, { allowed: true }>;
}) => {
  const notOwner = `Address ${signer} is not the owner of ${name}`;
  switch (permission.reason) {
    case "unsupported-resolver": return notOwner;
    case "refused": return `${notOwner} and cannot set its ${key} record on resolver ${permission.resolver}`;
    case "unavailable": return `${notOwner}, and its ${key} record permission could not be checked`;
  }
};

const isRevert = (error: unknown) => error instanceof BaseError && error.walk(cause =>
  cause instanceof ContractFunctionRevertedError
  || cause instanceof ExecutionRevertedError
  || cause instanceof RawContractError) !== null;

const findTrustedResolver = async (client: EnsPublicClient, name: string) => {
  const chainId = client.chain.id;
  const deployment = deployments[chainId];
  if (!deployment) return null;
  // ensjs bundles its own viem, so its client type is unrelated to viem/actions' Client.
  const publicClient = client as unknown as Client;
  const [found, , foundOffset] = await readContract(publicClient, {
    address: deployment.universalResolver, abi, functionName: "findResolver",
    args: [toHex(packetToBytes(name))],
  });
  // Unmigrated v1 names resolve through a read-only forwarder; their records
  // live on the resolver set on the name's own node in the v1 registry.
  const isV1Name = isAddressEqual(found, deployment.v1ForwardingResolver);
  const resolver = isV1Name
    ? await readContract(publicClient, { address: V1_REGISTRY, abi, functionName: "resolver", args: [namehash(name)] })
    : found;
  const offset = isV1Name ? 0n : foundOffset;
  if (isAddressEqual(resolver, zeroAddress)) return null;
  const implementation = isPublicResolver(chainId, resolver) && offset === 0n
    ? null
    : await readContract(publicClient, {
      address: deployment.verifiableFactory, abi, functionName: "verifyContract", args: [resolver],
    }).catch((error) => {
      // The factory reverts for any address that is not one of its proxies.
      if (isRevert(error)) return null;
      throw error;
    });
  const kind = getTrustedResolverKind({ chainId, resolver, offset, implementation });
  return kind ? { kind, address: getAddress(resolver) } : null;
};

// The cast bridges ensjs's bundled viem types, as in findTrustedResolver.
const canCall = (client: EnsPublicClient, caller: Address, to: Address, data: Hex) =>
  call(client as unknown as Client, { account: caller, to, data }).then(() => true, (error) => {
    if (isRevert(error)) return false;
    throw error;
  });

/**
 * Whether the signer, or its certified HCA, could set this exact record on the
 * name's current resolver right now. Such a wallet can already point the record
 * at any image, so letting it upload grants nothing more.
 */
export const getRecordPermission = async ({ client, name, key, signer, value }: {
  client: EnsPublicClient;
  name: string;
  key: ImageRecordKey;
  signer: Address;
  value: string;
}): Promise<RecordPermission> => {
  try {
    const resolver = await findTrustedResolver(client, name);
    if (!resolver) return { allowed: false, reason: "unsupported-resolver" };
    const data = encodeSetText({ kind: resolver.kind, name, key, value });
    if (await canCall(client, signer, resolver.address, data))
      return { allowed: true, resolver: resolver.address, caller: signer };
    // Resolver roles are checked against msg.sender, and Manager wallets usually hold them through their HCA.
    const hca = await getSupportedHca(client, signer);
    if (hca && await canCall(client, hca, resolver.address, data))
      return { allowed: true, resolver: resolver.address, caller: hca };
    return { allowed: false, reason: "refused", resolver: resolver.address };
  }
  catch (error) {
    console.error("Error while checking record permission");
    console.error(error);
    return { allowed: false, reason: "unavailable" };
  }
};
