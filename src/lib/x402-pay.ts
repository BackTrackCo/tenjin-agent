import { x402Client, x402HTTPClient } from '@x402/core/client';
import type { PaymentPolicy } from '@x402/core/client';
import { ExactEvmScheme } from '@x402/evm';
import { BuilderCodeClientExtension } from '@x402/extensions/builder-code';
import type { ClientEvmSigner } from '@x402/evm';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';
import type { TypedDataDefinition } from 'viem';
import { getAddress } from 'viem';
import { CliError } from './errors';
import { sanitizeForTerminal } from './output';
import { USDC_ADDRESS } from './usdc';
import type { EverVerbSigner } from './wallet/provider';
import { isRecord } from './guards';
import { ADDRESS_RE } from './ids';

/**
 * x402 exact-scheme payment construction (spec 10 sanctioned deps: @x402/* +
 * viem). Given the server's decoded PAYMENT-REQUIRED and a structural signer, it
 * produces the `PAYMENT-SIGNATURE` header the paid re-request carries. The base
 * exact flow needs only `address` + `signTypedData` (no RPC), so this never
 * touches the network, the signature is an offline EIP-712/EIP-3009 authorization
 * the facilitator settles.
 */

export interface BuiltPayment {
  /** The `PAYMENT-SIGNATURE` header(s) to attach to the paid re-request. */
  headers: Record<string, string>;
  /** The exact amount authorized, atomic USDC (from accepts[0]). */
  amountAtomic: bigint;
  /** The wallet that signed it, read from the signer, never the payload: who
   *  paid, whatever shape the scheme's payload has. */
  payer: string;
  /** The signed EIP-3009 authorization's identity, when the scheme used one,
   *  with the network and token of the requirement it was signed for: enough
   *  to ask that token later whether it was spent. */
  authorization?: {
    from: string;
    nonce: string;
    validBefore: string;
    network: string;
    asset: string;
  };
}

/** `payload.authorization`'s `from`, `nonce` and `validBefore`, on the
 *  requirement's network and asset, or nothing. */
function authorizationOf(
  payload: unknown,
  requirement: Pick<PaymentRequirements, 'network' | 'asset'>,
): BuiltPayment['authorization'] {
  const inner = (payload as { payload?: { authorization?: unknown } } | null)?.payload;
  const auth = inner?.authorization;
  if (auth === null || typeof auth !== 'object') return undefined;
  const { from, nonce, validBefore } = auth as Record<string, unknown>;
  if (typeof from !== 'string' || !ADDRESS_RE.test(from)) return undefined;
  if (typeof nonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) return undefined;
  const before = typeof validBefore === 'number' ? String(validBefore) : validBefore;
  if (typeof before !== 'string' || !/^\d+$/.test(before)) return undefined;
  return {
    from,
    nonce,
    validBefore: before,
    network: requirement.network,
    asset: requirement.asset,
  };
}

/**
 * Build the payment header for the first advertised requirement. The read route
 * advertises exactly one `exact` requirement; if the scheme isn't the exact-EVM
 * this CLI supports, it fails PAYMENT_FAILED rather than signing something the
 * facilitator will reject.
 */
/**
 * The only asset/chain pairs this CLI will EVER sign for: canonical USDC on
 * Base, and on Base Sepolia for previews. Both are 6-decimal, so every USD
 * display and cap in the CLI stays truthful. Without this pin, a hostile or
 * misconfigured 402 (reachable via --base-url or a candidate URL) could name
 * any eip155 chain, any token, and its own payTo: the signed EIP-3009
 * authorization is a bearer instrument valid on that chain's contract directly,
 * no EverVerb facilitator required. Asset compare is checksummed via getAddress.
 */
const ALLOWED_USDC_BY_NETWORK: Record<string, string> = {
  'eip155:8453': USDC_ADDRESS,
  'eip155:84532': '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
};

/**
 * EverVerb's registered ERC-8021 builder code, claimed here as the client service
 * code (`s`). One value, not a CLI-specific second code: Base registers one code
 * per account, and Schema 2 already separates the roles structurally, so a
 * payment this CLI brokers to EverVerb carries the code in BOTH `a` (seller) and
 * `s` (client) while a payment to any other seller carries it only in `s`. It
 * names the client, never the user, and is public by construction. Attribution
 * only, never proof: the ERC-8021 suffix is emitted by the FACILITATOR at
 * settlement, so a facilitator without the extension registered puts nothing on
 * chain, and `s` is unauthenticated and seller-writable, so an occurrence of the
 * code proves nothing about who brokered the payment. Constant, not
 * configurable: a per-install override would make the code meaningless as a
 * client identity.
 */
export const TENJIN_CLI_BUILDER_CODE = 'bc_kc0altv3';

/**
 * Drop any `builder-code.info.s` the SELLER declared, leaving its `a` and schema
 * untouched. Without this a 402 that names its own `s` silently wins: the SDK
 * merges the enriched payload onto the server's extensions as the base and
 * copies a client field only where the server left it unset, so the client
 * extension's `{info: {s}}` is discarded and EverVerb's code never reaches the
 * payload, with no error. Narrowing the top-level `extensions` key set does not
 * help, the override lives inside the entry. Per ERC-8021 Schema 2 `a` is the
 * seller's to declare and `s` is the client's, so removing it here restores the
 * roles rather than suppressing seller data, and this is client-side composition
 * of what we send: nothing off-spec goes on the wire.
 */
function withoutSellerServiceCodes(
  extensions: PaymentRequired['extensions'],
  key: string,
): PaymentRequired['extensions'] {
  const entry = extensions?.[key];
  if (!isRecord(entry) || !isRecord(entry.info)) return extensions;
  const info = { ...entry.info };
  delete info.s;
  return { ...extensions, [key]: { ...entry, info } };
}

/**
 * THE SDK OWNS SELECTION AND PAYLOAD; THIS FILE OWNS WHAT THIS WALLET HOLDS.
 *
 * `x402Client.selectPaymentRequirements` filters a 402's `accepts` to the
 * (network, scheme) pairs registered on the client, runs the registered
 * policies, and picks from what survives. Registering the exact EVM scheme for
 * the Base networks therefore IS the selection rule, and the canonical-USDC pin
 * below is a policy, which the SDK applies as a veto and never as a licence.
 *
 * It replaces a hand-rolled `accepts[0]`, which registered the scheme for
 * whatever network the FIRST entry named and then agreed that entry was
 * supported. Against CoinMarketCap, whose live 402 lists seven entries with BNB
 * chain first and Base USDC third, every quote was priced against an
 * 18-decimal BNB entry and refused before anything was signed.
 */
export function createPayerClient(getSigner: () => EverVerbSigner): {
  core: x402Client;
  http: x402HTTPClient;
  builderCodeKey: string;
} {
  // LAZY, so selection can run before the wallet is opened: the price check and
  // the advertised-terms check both happen before a signer exists on purpose,
  // and neither reads an address.
  const lazy: ClientEvmSigner = {
    get address() {
      return getSigner().address;
    },
    signTypedData: (message) =>
      getSigner().signTypedData(message as unknown as TypedDataDefinition),
  };
  const core = new x402Client();
  for (const network of Object.keys(ALLOWED_USDC_BY_NETWORK)) {
    core.register(network as `${string}:${string}`, new ExactEvmScheme(lazy));
  }
  core.registerPolicy(canonicalUsdcOnly);
  core.registerPolicy(eip3009Only);
  // The SDK (2.21+) runs this hook on every payment, so every seller gets
  // EverVerb's service code; a seller that declared `builder-code` also gets its
  // own fields echoed. Both are the SDK's own payload.
  const builderCode = new BuilderCodeClientExtension(TENJIN_CLI_BUILDER_CODE);
  core.registerExtension(builderCode);
  return { core, http: new x402HTTPClient(core), builderCodeKey: builderCode.key };
}

/**
 * The SDK's header reader for a read where no payer client exists: a job's
 * answer read in a later call, and the routing quote, read before the wallet
 * is opened and by the router check. Nothing is registered on it, so it reads
 * headers and can build no payment. Where a payer client exists, its own
 * `http` reads instead.
 */
export const headerReader = new x402HTTPClient(new x402Client());

/**
 * A VETO, in the SDK's own vocabulary: the scheme registration already limits
 * the networks, and this drops any entry on one of them whose asset is not that
 * network's canonical USDC. Without it a seller could advertise `exact` on Base
 * in a token of its choosing, and the signed EIP-3009 authorization is valid
 * against that token's contract directly, no facilitator required.
 */
export const canonicalUsdcOnly: PaymentPolicy = (_version, requirements) =>
  requirements.filter(isCanonicalUsdc);

/**
 * EIP-3009 ONLY, until this CLI supports Permit2. The SDK signs a Permit2
 * transfer for an entry whose `extra.assetTransferMethod` asks for one, and
 * that cannot settle without a Permit2 allowance this CLI never sets (the
 * facilitator answers `invalid_exact_evm_permit2_payload_allowance_required`).
 * An entry that names no method is
 * EIP-3009, as the SDK reads it; any other method is dropped too.
 */
export const eip3009Only: PaymentPolicy = (_version, requirements) =>
  requirements.filter(signsEip3009);

/** The transfer method an entry asks for, as the seller wrote it. */
function transferMethod(entry: Pick<PaymentRequirements, 'extra'>): unknown {
  return (entry.extra as Record<string, unknown> | undefined)?.assetTransferMethod;
}

/** Whether the SDK would sign an EIP-3009 authorization for this entry. */
export function signsEip3009(entry: Pick<PaymentRequirements, 'extra'>): boolean {
  const method = transferMethod(entry);
  return method === undefined || method === 'eip3009';
}

/**
 * Whether an entry names canonical USDC on a chain this CLI pays on. Only such
 * an amount is 6-decimal by construction, so only it may be shown in USD.
 */
export function isCanonicalUsdc(entry: Pick<PaymentRequirements, 'network' | 'asset'>): boolean {
  const allowed = ALLOWED_USDC_BY_NETWORK[entry.network];
  if (allowed === undefined) return false;
  try {
    return getAddress(entry.asset) === getAddress(allowed);
  } catch {
    return false;
  }
}

/**
 * The entry the SDK would pay, or undefined when it would pay none. The SDK
 * throws on an empty selection; callers here have their own named refusals, so
 * the throw becomes an absence. `want` narrows it to a caller's advertised
 * terms, which is a further veto and never a widening.
 */
export function selectPayableRequirement(
  core: x402Client,
  paymentRequired: PaymentRequired,
  want?: { network?: string; asset?: string },
): PaymentRequirements | undefined {
  const approved = supportedEntries(paymentRequired);
  if (want === undefined) return sdkSelect(core, paymentRequired) ?? approved[0];
  // A caller holding terms wants the supported entry that matches THEM, so the
  // search runs over the same policy-approved set the SDK would choose from
  // rather than over the raw list.
  return approved.find(
    (r) =>
      (want.network === undefined || r.network === want.network) &&
      (want.asset === undefined || sameAsset(r.asset, want.asset)),
  );
}

/**
 * The entries the SDK's selection would consider: the registered networks, the
 * `exact` scheme, and the canonical-USDC policy. Spelled here because the
 * SDK's own `selectPaymentRequirements` is typed private at 2.17.0, so this is
 * the set the adapter below falls back to and the set a terms-narrowed search
 * runs over; the SIGNATURE always goes through the SDK either way.
 */
function supportedEntries(paymentRequired: PaymentRequired): PaymentRequirements[] {
  return canonicalUsdcOnly(paymentRequired.x402Version, paymentRequired.accepts).filter(
    (r) =>
      r.scheme === 'exact' && ALLOWED_USDC_BY_NETWORK[r.network] !== undefined && signsEip3009(r),
  );
}

/**
 * The SDK's own selector when it is reachable. `selectPaymentRequirements` is
 * public at runtime and carries the registered schemes, the policies and the
 * configured selector, which is exactly the decision wanted here; it is only
 * typed private, so the call is adapted rather than reimplemented, and an SDK
 * that ever removes it degrades to {@link supportedEntries} rather than
 * breaking. A test pins the two agreeing on a multi-network challenge.
 */
function sdkSelect(
  core: x402Client,
  paymentRequired: PaymentRequired,
): PaymentRequirements | undefined {
  const select = (
    core as unknown as {
      selectPaymentRequirements?: (
        version: number,
        accepts: readonly PaymentRequirements[],
      ) => PaymentRequirements;
    }
  ).selectPaymentRequirements;
  if (typeof select !== 'function') return undefined;
  try {
    return select.call(core, paymentRequired.x402Version, paymentRequired.accepts);
  } catch {
    return undefined;
  }
}

function sameAsset(a: string, b: string): boolean {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return a.toLowerCase() === b.toLowerCase();
  }
}

/**
 * The named refusal when a 402 advertises nothing this wallet can pay. An
 * entry it would pay but for its transfer method is named by that method:
 * Permit2 only when it asks for `permit2`, any other as the seller wrote it.
 */
export function noPayableRequirement(accepts: readonly PaymentRequirements[]): CliError {
  const advertised = accepts.map((a) => `${a.scheme}/${a.network}/${a.asset}`);
  const unsigned = accepts.find(
    (a) => a.scheme === 'exact' && isCanonicalUsdc(a) && !signsEip3009(a),
  );
  const method = unsigned !== undefined ? transferMethod(unsigned) : undefined;
  const permit2 = method === 'permit2';
  return new CliError(
    'PAYMENT_FAILED',
    accepts.length === 0
      ? 'The 402 advertised no payment requirements.'
      : permit2
        ? 'The 402 asks for a Permit2 transfer, which this CLI does not sign: it pays USDC on Base by EIP-3009 only.'
        : unsigned !== undefined
          ? `This payment method is not supported: the 402 asks for the transfer method "${sanitizeForTerminal(String(method)).slice(0, 100)}", and this CLI pays USDC on Base by EIP-3009 only.`
          : 'The 402 advertises nothing this CLI can pay: it lists no exact-scheme entry in canonical USDC on Base.',
    {
      fix: 'Only USDC on Base (eip155:8453) by EIP-3009, or Base Sepolia for previews, is supported. Nothing was signed.',
      ...(accepts.length > 0
        ? { details: { advertised, ...(permit2 ? { reason: 'permit2' } : {}) } }
        : {}),
    },
  );
}

/**
 * Build the `PAYMENT-SIGNATURE` header for the entry the SDK selects, or for
 * `only` when the caller has already selected one and wants that exact deal
 * signed. Selection, payload construction and header encoding are all the
 * SDK's; what stays here is which networks and assets this wallet holds.
 */
export async function buildExactPayment(
  paymentRequired: PaymentRequired,
  signer: EverVerbSigner,
  only?: PaymentRequirements,
): Promise<BuiltPayment> {
  const { core, http, builderCodeKey } = createPayerClient(() => signer);
  const requirement = only ?? selectPayableRequirement(core, paymentRequired);
  if (requirement === undefined) throw noPayableRequirement(paymentRequired.accepts);
  // THE SDK'S PER-PAYMENT CAP IS THE AUTHORIZED AMOUNT. Since 2.23 the client
  // refuses anything over $1 unless told otherwise; the spend policy has already
  // authorized this exact requirement (with consent when it is manual), so the
  // cap is set to it: the SDK then signs that amount and nothing larger.
  core.setSpendControls({
    allowedAssets: [
      {
        network: requirement.network,
        asset: requirement.asset,
        maxAmountPerPayment: requirement.amount,
      },
    ],
  });

  // A single-accept challenge, so nothing can re-select a different or costlier
  // entry between the check and the signature. Narrow `accepts` only, so the
  // extensions the seller declared still ride along.
  const bound: PaymentRequired = {
    ...paymentRequired,
    accepts: [requirement],
    extensions: withoutSellerServiceCodes(paymentRequired.extensions, builderCodeKey),
  };

  let headers: Record<string, string>;
  let authorization: BuiltPayment['authorization'];
  try {
    const payload = await http.createPaymentPayload(bound);
    headers = http.encodePaymentSignatureHeader(payload);
    authorization = authorizationOf(payload, requirement);
  } catch (err) {
    throw new CliError('PAYMENT_FAILED', 'Could not build the x402 payment authorization.', {
      fix: 'Confirm the wallet is a supported EVM account on the advertised network.',
      cause: err,
    });
  }

  return {
    headers,
    amountAtomic: BigInt(requirement.amount),
    payer: signer.address,
    ...(authorization !== undefined ? { authorization } : {}),
  };
}
