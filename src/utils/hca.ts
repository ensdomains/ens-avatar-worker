import { Address, Client, getAddress, isAddressEqual, parseAbi, zeroAddress } from "viem";
import { readContract } from "viem/actions";
import type { EnsPublicClient } from "./chains";

// Pinned to the standalone-HCA 1.1.0 deployments used by Manager.
const deployments: Record<number, { factory: Address; verifier: Address; implementation: Address }> = {
  1: {
    factory: "0x742bf21897a78e2C98cC5f5C5473A370a081e561",
    verifier: "0x77510ba162dfeA3d8989E3f0928a691B345730D2",
    implementation: "0x116F462FA078ec0009e9b25DCd60309E70aaC4F4",
  },
  11155111: {
    factory: "0x28Fff1372621B49A54f21b68BAa77991BA7AbF5a",
    verifier: "0x85dd30ad2F0aB38a1e30512Ca086F2b64c37Ec2e",
    implementation: "0x33A32aecf5309Da11d03bf21478e6B7c41D9F75e",
  },
};
const abi = parseAbi([
  "function authorizedOwnerOf(address hca) view returns (address)",
  "function verifyContract(address proxy) view returns (address)",
  "function owner() view returns (address)",
  "function accountId() view returns (string)",
  "function deploymentSalt(address owner, address hcaImplementation, uint256 userSalt) view returns (uint256)",
  "function predictProxyAddress(address deployer, uint256 salt) view returns (address)",
]);
// Manager deploys every standalone HCA with user salt 0.
const USER_SALT = 0n;

const readSupportedHcaOwner = async (client: EnsPublicClient, hca: Address) => {
  const deployment = deployments[client.chain.id];
  if (!deployment) return null;
  // The factory returns zero for accounts it does not certify. Do not trust an
  // arbitrary contract's owner() getter as permission to upload for a name.
  const publicClient = client as unknown as Client;
  const authorizedOwner = await readContract(publicClient, {
    address: deployment.factory, abi, functionName: "authorizedOwnerOf", args: [hca],
  });
  if (isAddressEqual(authorizedOwner, zeroAddress)) return null;
  const [owner, accountId, implementation] = await Promise.all([
    readContract(publicClient, { address: hca, abi, functionName: "owner" }),
    readContract(publicClient, { address: hca, abi, functionName: "accountId" }),
    readContract(publicClient, {
      address: deployment.verifier, abi, functionName: "verifyContract", args: [hca],
    }),
  ]);
  return isAddressEqual(owner, authorizedOwner)
    && accountId === "ens-standalone-hca.1.1.0"
    && isAddressEqual(implementation, deployment.implementation)
    ? getAddress(owner)
    : null;
};

// A failed or unsupported proof must never grant access. Existing EOA owner
// uploads remain valid even if the HCA factory cannot be reached.
export const getSupportedHcaOwner = (client: EnsPublicClient, hca: Address) =>
  readSupportedHcaOwner(client, hca).catch(() => null);

const readSupportedHca = async (client: EnsPublicClient, owner: Address) => {
  const deployment = deployments[client.chain.id];
  if (!deployment) return null;
  // Same cast as readSupportedHcaOwner: ensjs bundles its own viem types.
  const publicClient = client as unknown as Client;
  const salt = await readContract(publicClient, {
    address: deployment.factory, abi, functionName: "deploymentSalt",
    args: [owner, deployment.implementation, USER_SALT],
  });
  const hca = await readContract(publicClient, {
    address: deployment.verifier, abi, functionName: "predictProxyAddress", args: [deployment.factory, salt],
  });
  // The predicted address only counts once the factory certifies it for this owner.
  const certifiedOwner = await readSupportedHcaOwner(client, hca);
  return certifiedOwner && isAddressEqual(certifiedOwner, owner) ? getAddress(hca) : null;
};

// The signer's own HCA, if Manager deployed one for it. Fails closed like getSupportedHcaOwner.
export const getSupportedHca = (client: EnsPublicClient, owner: Address) =>
  readSupportedHca(client, owner).catch(() => null);
