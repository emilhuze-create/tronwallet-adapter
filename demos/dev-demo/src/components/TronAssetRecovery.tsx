import { useEffect, useMemo, useState } from 'react';
import { Alert, Box, Button, Card, CardContent, Divider, Link, Stack, TextField, Typography } from '@mui/material';
import type { Adapter, Transaction } from '@tronweb3/tronwallet-abstract-adapter';
import { TronWeb } from 'tronweb';
import { CHAIN_ID, TRONSCAN_URL } from '../config';

type Resource = 'BANDWIDTH' | 'ENERGY';

type AccountSnapshot = {
  balance: bigint;
  legacyFrozen: Record<Resource, bigint>;
  frozenV2: Array<{ resource: Resource; amount: bigint }>;
  unfrozenV2: Array<{ amount: bigint; expiresAt: number }>;
  votes: Array<{ address: string; count: bigint }>;
};

type TokenBalance = {
  id: string;
  name: string;
  symbol: string;
  decimals: number;
  balance: bigint;
};

type Notice = { severity: 'success' | 'error'; message: string };

const TRONGRID_HOSTS: Record<string, string> = {
  [CHAIN_ID.Mainnet]: 'https://api.trongrid.io',
  [CHAIN_ID.Shasta]: 'https://api.shasta.trongrid.io',
  [CHAIN_ID.Nile]: 'https://nile.trongrid.io',
};

const TRONGRID_API_KEY = import.meta.env.VITE_TRONGRID_API_KEY;
const MAX_SAFE_AMOUNT = BigInt(Number.MAX_SAFE_INTEGER);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readField(record: Record<string, unknown>, camelName: string, snakeName: string): unknown {
  return record[camelName] ?? record[snakeName];
}

function readAmount(value: unknown, label: string): bigint {
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (value === undefined || value === null) return 0n;
  throw new Error(`The network returned an invalid ${label} amount.`);
}

function readArray(value: unknown, label: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`The network returned invalid ${label} data.`);
  return value;
}

function parseResource(value: unknown): Resource {
  if (value === 'BANDWIDTH' || value === 'ENERGY') return value;
  throw new Error('The network returned an unsupported frozen resource.');
}

function parseAccount(value: unknown): AccountSnapshot {
  if (!isRecord(value)) throw new Error('The network returned invalid account data.');

  const accountResources = isRecord(value.account_resource)
    ? value.account_resource
    : isRecord(value.accountResource)
      ? value.accountResource
      : {};

  const legacyFrozen: Record<Resource, bigint> = {
    BANDWIDTH: readAmount(
      readField(accountResources, 'frozenBalanceForBandwidth', 'frozen_balance_for_bandwidth'),
      'legacy bandwidth'
    ),
    ENERGY: readAmount(
      readField(accountResources, 'frozenBalanceForEnergy', 'frozen_balance_for_energy'),
      'legacy energy'
    ),
  };

  const frozenV2 = readArray(value.frozenV2 ?? value.frozen_v2, 'Stake 2.0 frozen').map((item) => {
    if (!isRecord(item)) throw new Error('The network returned invalid Stake 2.0 frozen data.');
    return {
      resource: parseResource(item.type),
      amount: readAmount(item.amount, 'Stake 2.0 frozen'),
    };
  });

  const unfrozenV2 = readArray(value.unfrozenV2 ?? value.unfrozen_v2, 'unfrozen').map((item) => {
      if (!isRecord(item)) throw new Error('The network returned invalid unfreezing data.');
      const entry = item;
      const expiresAt = readAmount(readField(entry, 'unfreezeExpireTime', 'unfreeze_expire_time'), 'unfreeze expiry');
      if (expiresAt > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('The network returned an invalid unfreeze expiry.');
      }
      return {
        amount: readAmount(readField(entry, 'unfreezeAmount', 'unfreeze_amount'), 'unfrozen'),
        expiresAt: Number(expiresAt),
      };
    });

  const votes = readArray(value.votes, 'vote').map((item) => {
      if (!isRecord(item)) throw new Error('The network returned invalid vote data.');
      const entry = item;
      const address = readField(entry, 'voteAddress', 'vote_address');
      if (typeof address !== 'string') throw new Error('The network returned an invalid vote address.');
      return {
        address,
        count: readAmount(readField(entry, 'voteCount', 'vote_count'), 'vote'),
      };
    });

  return {
    balance: readAmount(value.balance, 'account balance'),
    legacyFrozen,
    frozenV2,
    unfrozenV2,
    votes,
  };
}

async function fetchTokenBalances(host: string, address: string): Promise<TokenBalance[]> {
  const balances: TokenBalance[] = [];
  let fingerprint: string | undefined;

  for (let page = 0; page < 10; page += 1) {
    const url = new URL(`${host}/v1/accounts/${encodeURIComponent(address)}/tokens`);
    url.searchParams.set('limit', '200');
    url.searchParams.set('only_confirmed', 'true');
    if (fingerprint) url.searchParams.set('fingerprint', fingerprint);

    const response = await fetch(url, {
      headers: TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': TRONGRID_API_KEY } : undefined,
    });
    if (!response.ok) throw new Error(`Token index request failed (${response.status}).`);

    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      throw new Error('The token index returned an invalid response.');
    }

    for (const item of payload.data) {
      if (!isRecord(item)) throw new Error('The token index returned an invalid token entry.');
      const id = readField(item, 'tokenId', 'token_id');
      if (typeof id !== 'string') throw new Error('The token index returned a token without an address.');
      const decimalsValue = readField(item, 'tokenDecimal', 'token_decimal');
      const decimals = typeof decimalsValue === 'number' ? decimalsValue : Number(decimalsValue);
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
        throw new Error(`The token index returned invalid decimals for ${id}.`);
      }
      const balance = readAmount(item.balance, `token ${id}`);
      if (balance === 0n) continue;

      const name = readField(item, 'tokenName', 'token_name');
      const symbol = readField(item, 'tokenAbbr', 'token_abbr');
      balances.push({
        id,
        name: typeof name === 'string' ? name : id,
        symbol: typeof symbol === 'string' ? symbol : '',
        decimals,
        balance,
      });
    }

    const metadata = isRecord(payload.meta) ? payload.meta : {};
    const nextFingerprint = metadata.fingerprint;
    if (typeof nextFingerprint !== 'string' || nextFingerprint.length === 0) return balances;
    if (nextFingerprint === fingerprint) throw new Error('Token index pagination did not advance.');
    fingerprint = nextFingerprint;
  }

  throw new Error('Token index pagination exceeded the supported scan limit.');
}

function formatSun(value: bigint): string {
  const whole = value / 1_000_000n;
  const fraction = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function formatToken(value: bigint, decimals: number): string {
  if (decimals === 0) return value.toString();
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function parseTrxAmount(value: string): bigint {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(value)) {
    throw new Error('Enter a positive TRX amount with up to 6 decimal places.');
  }
  const [whole, fraction = ''] = value.split('.');
  const amount = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  if (amount <= 0n) throw new Error('Enter an amount greater than zero.');
  if (amount > MAX_SAFE_AMOUNT) throw new Error('The requested amount exceeds the safe transaction amount limit.');
  return amount;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.';
}

export function TronAssetRecovery({ address, chainId, adapter }: { address: string; chainId: string; adapter?: Adapter }) {
  const host = TRONGRID_HOSTS[chainId];
  const client = useMemo(() => (host ? new TronWeb({ fullHost: host }) : undefined), [host]);
  const [snapshot, setSnapshot] = useState<AccountSnapshot>();
  const [tokens, setTokens] = useState<TokenBalance[]>([]);
  const [tokenError, setTokenError] = useState('');
  const [inventoryError, setInventoryError] = useState('');
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [amounts, setAmounts] = useState<Record<Resource, string>>({ BANDWIDTH: '', ENERGY: '' });
  const [notice, setNotice] = useState<Notice>();
  const explorer = Object.entries(TRONSCAN_URL).find(([id]) => id === chainId)?.[1];

  useEffect(() => {
    setSnapshot(undefined);
    setTokens([]);
    setInventoryError('');
    setTokenError('');
    setNotice(undefined);
  }, [address, chainId]);

  async function refreshInventory() {
    if (!address || !client || !host) return;
    setLoading(true);
    setInventoryError('');
    setTokenError('');
    setSnapshot(undefined);
    setTokens([]);

    try {
      const [accountResult, tokenResult] = await Promise.allSettled([
        client.trx.getAccount(address),
        fetchTokenBalances(host, address),
      ]);

      if (accountResult.status === 'rejected') {
        throw new Error(`Could not load account stake and votes: ${errorMessage(accountResult.reason)}`);
      }
      setSnapshot(parseAccount(accountResult.value));

      if (tokenResult.status === 'rejected') {
        setTokenError(errorMessage(tokenResult.reason));
      } else {
        setTokens(tokenResult.value);
      }
    } catch (error) {
      setInventoryError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }

  async function signAndBroadcast(transaction: Transaction) {
    if (!adapter?.connected || !client) throw new Error('Connect a wallet on a supported TRON network first.');
    const signed = await adapter.signTransaction(transaction);
    const result = await client.trx.sendRawTransaction(signed);
    if (!result.result) {
      throw new Error(typeof result.message === 'string' ? result.message : 'The network rejected the transaction.');
    }
    const txid = 'txid' in result && typeof result.txid === 'string' ? result.txid : '';
    setNotice({ severity: 'success', message: `Transaction submitted${txid ? `: ${txid}` : '.'} Refresh the inventory to check its status.` });
  }

  async function requestV2Unfreeze(resource: Resource) {
    if (!snapshot || !client) return;
    setActionBusy(true);
    setNotice(undefined);
    try {
      const amount = parseTrxAmount(amounts[resource]);
      const available = snapshot.frozenV2.filter((item) => item.resource === resource).reduce((total, item) => total + item.amount, 0n);
      if (amount > available) throw new Error('The requested amount is greater than the frozen balance for this resource.');
      if (!window.confirm(`Request unfreezing ${formatSun(amount)} TRX of ${resource}? The funds may be unavailable during the protocol cooldown.`)) return;

      const transaction = await client.transactionBuilder.unfreezeBalanceV2(Number(amount), resource, address);
      await signAndBroadcast(transaction);
    } catch (error) {
      setNotice({ severity: 'error', message: errorMessage(error) });
    } finally {
      setActionBusy(false);
    }
  }

  async function requestLegacyUnfreeze(resource: Resource) {
    if (!snapshot || !client) return;
    setActionBusy(true);
    setNotice(undefined);
    try {
      if (snapshot.legacyFrozen[resource] === 0n) throw new Error(`No legacy ${resource} stake was found.`);
      if (!window.confirm(`Request unfreezing all legacy ${resource} stake (${formatSun(snapshot.legacyFrozen[resource])} TRX)?`)) return;
      const transaction = await client.transactionBuilder.unfreezeBalance(resource, address);
      await signAndBroadcast(transaction);
    } catch (error) {
      setNotice({ severity: 'error', message: errorMessage(error) });
    } finally {
      setActionBusy(false);
    }
  }

  async function withdrawMaturedUnfreeze() {
    if (!snapshot || !client) return;
    setActionBusy(true);
    setNotice(undefined);
    try {
      const matured = snapshot.unfrozenV2.filter((item) => item.expiresAt <= Date.now() && item.amount > 0n);
      if (matured.length === 0) throw new Error('No matured Stake 2.0 unfreeze balance was found.');
      if (!window.confirm(`Withdraw ${formatSun(matured.reduce((total, item) => total + item.amount, 0n))} TRX to this wallet?`)) return;
      const transaction = await client.transactionBuilder.withdrawExpireUnfreeze(address);
      await signAndBroadcast(transaction);
    } catch (error) {
      setNotice({ severity: 'error', message: errorMessage(error) });
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <Card sx={{ width: '100%', maxWidth: 1200, margin: '24px auto' }}>
      <CardContent>
        <Stack spacing={2}>
          <Typography variant="h5">TRON asset inventory and unfreeze</Typography>
          <Typography color="text.secondary">
            Reads native account stake and votes from TronGrid and indexed token balances. Transaction buttons require wallet approval.
            DEX liquidity, lending, and arbitrary contract deposits need protocol-specific support and are not discovered here.
          </Typography>
          {!address && <Alert severity="info">Connect a TRON wallet to inspect its account.</Alert>}
          {address && !host && <Alert severity="warning">The connected network is not supported by this demo.</Alert>}
          {address && host && (
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'center' }}>
              <Typography sx={{ overflowWrap: 'anywhere' }}>
                {address} {explorer && <Link href={`${explorer}#/address/${address}`} target="_blank" rel="noreferrer">View on TronScan</Link>}
              </Typography>
              <Button variant="contained" disabled={loading} onClick={refreshInventory}>
                {loading ? 'Loading…' : 'Refresh inventory'}
              </Button>
            </Stack>
          )}
          {inventoryError && <Alert severity="error">{inventoryError}</Alert>}
          {notice && <Alert severity={notice.severity}>{notice.message}</Alert>}

          {snapshot && (
            <>
              <Divider />
              <Typography variant="h6">Account and stake</Typography>
              <Typography>Available TRX: {formatSun(snapshot.balance)}</Typography>
              <Typography>
                Legacy frozen: Bandwidth {formatSun(snapshot.legacyFrozen.BANDWIDTH)} TRX; Energy {formatSun(snapshot.legacyFrozen.ENERGY)} TRX
              </Typography>

              {snapshot.frozenV2.length > 0 ? (
                <Stack spacing={1}>
                  <Typography variant="subtitle1">Stake 2.0 frozen balances</Typography>
                  {(['BANDWIDTH', 'ENERGY'] as const).map((resource) => {
                    const available = snapshot.frozenV2
                      .filter((item) => item.resource === resource)
                      .reduce((total, item) => total + item.amount, 0n);
                    if (available === 0n) return null;
                    return (
                      <Stack key={resource} direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'center' }}>
                        <Typography sx={{ minWidth: 220 }}>{resource}: {formatSun(available)} TRX</Typography>
                        <TextField
                          label="Amount (TRX)"
                          size="small"
                          value={amounts[resource]}
                          onChange={(event) => setAmounts((previous) => ({ ...previous, [resource]: event.target.value }))}
                        />
                        <Button disabled={actionBusy || !adapter?.connected} onClick={() => requestV2Unfreeze(resource)}>
                          Request unfreeze
                        </Button>
                      </Stack>
                    );
                  })}
                </Stack>
              ) : (
                <Typography>No Stake 2.0 frozen balance found.</Typography>
              )}

              {(snapshot.legacyFrozen.BANDWIDTH > 0n || snapshot.legacyFrozen.ENERGY > 0n) && (
                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                  {(['BANDWIDTH', 'ENERGY'] as const)
                    .filter((resource) => snapshot.legacyFrozen[resource] > 0n)
                    .map((resource) => (
                      <Button key={resource} disabled={actionBusy || !adapter?.connected} onClick={() => requestLegacyUnfreeze(resource)}>
                        Request legacy {resource} unfreeze
                      </Button>
                    ))}
                </Stack>
              )}

              {snapshot.unfrozenV2.length > 0 && (
                <Box>
                  <Typography variant="subtitle1">Unfreezing balances</Typography>
                  {snapshot.unfrozenV2.map((item, index) => (
                    <Typography key={`${item.expiresAt}-${index}`}>
                      {formatSun(item.amount)} TRX — {item.expiresAt <= Date.now() ? 'withdrawable' : `available after ${new Date(item.expiresAt).toLocaleString()}`}
                    </Typography>
                  ))}
                  {snapshot.unfrozenV2.some((item) => item.expiresAt <= Date.now() && item.amount > 0n) && (
                    <Button disabled={actionBusy || !adapter?.connected} onClick={withdrawMaturedUnfreeze}>
                      Withdraw matured unfreeze to this wallet
                    </Button>
                  )}
                </Box>
              )}

              <Box>
                <Typography variant="subtitle1">Witness votes</Typography>
                {snapshot.votes.length === 0 ? (
                  <Typography color="text.secondary">No votes reported for this account.</Typography>
                ) : (
                  snapshot.votes.map((vote) => (
                    <Typography key={vote.address}>
                      {vote.address}: {vote.count.toString()} vote(s)
                    </Typography>
                  ))
                )}
              </Box>
            </>
          )}

          {(snapshot || tokenError || tokens.length > 0) && (
            <>
              <Divider />
              <Typography variant="h6">Indexed token balances</Typography>
              {tokenError && <Alert severity="warning">Token lookup failed: {tokenError}</Alert>}
              {!tokenError && tokens.length === 0 && <Typography color="text.secondary">No token balances found.</Typography>}
              {tokens.map((token) => (
                <Typography key={token.id} sx={{ overflowWrap: 'anywhere' }}>
                  {token.name}{token.symbol ? ` (${token.symbol})` : ''}: {formatToken(token.balance, token.decimals)} — {token.id}
                </Typography>
              ))}
            </>
          )}
          {loading && <Typography color="text.secondary">Loading account and token data…</Typography>}
          {host && TRONGRID_API_KEY && <Typography variant="caption" color="text.secondary">Using a configured TronGrid API key.</Typography>}
        </Stack>
      </CardContent>
    </Card>
  );
}
