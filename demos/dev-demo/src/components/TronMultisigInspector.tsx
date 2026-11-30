import { useMemo, useState } from 'react';
import { Alert, Button, Card, CardContent, Link, Stack, TextField, Typography } from '@mui/material';
import type { Adapter, Transaction } from '@tronweb3/tronwallet-abstract-adapter';
import { TronWeb } from 'tronweb';
import { CHAIN_ID, TRONSCAN_URL } from '../config';

type MultisigSnapshot = {
  address: string;
  owners: string[];
  threshold: bigint;
  transactionCount: bigint;
  pendingCount: bigint;
  balance: bigint;
  connectedAddressIsOwner: boolean;
};

const TRON_MAINNET_HOST = 'https://api.trongrid.io';
const TRONGRID_API_KEY = import.meta.env.VITE_TRONGRID_API_KEY;
const MAX_SAFE_AMOUNT = BigInt(Number.MAX_SAFE_INTEGER);
const FEE_LIMIT = 20_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readInteger(value: unknown, label: string): bigint {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'object' && value !== null) {
    const decimal = String(value);
    if (/^\d+$/.test(decimal)) return BigInt(decimal);
  }
  throw new Error(`The contract returned an invalid ${label}.`);
}

function formatSun(value: bigint): string {
  const whole = value / 1_000_000n;
  const fraction = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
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

export function TronMultisigInspector({
  address,
  chainId,
  adapter,
}: {
  address: string;
  chainId: string;
  adapter?: Adapter;
}) {
  const [contractAddress, setContractAddress] = useState('');
  const [amount, setAmount] = useState('');
  const [transactionId, setTransactionId] = useState('');
  const [snapshot, setSnapshot] = useState<MultisigSnapshot>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const client = useMemo(
    () =>
      new TronWeb({
        fullHost: TRON_MAINNET_HOST,
        ...(TRONGRID_API_KEY ? { headers: { 'TRON-PRO-API-KEY': TRONGRID_API_KEY } } : {}),
      }),
    []
  );
  const explorer = TRONSCAN_URL[CHAIN_ID.Mainnet];

  async function inspectContract() {
    setSnapshot(undefined);
    setError('');
    setStatus('');
    if (!TronWeb.isAddress(contractAddress)) {
      setError('Enter a valid TRON mainnet contract address.');
      return;
    }

    setBusy(true);
    try {
      const contract = await client.contract().at(contractAddress);
      const [ownersValue, thresholdValue, transactionCountValue, pendingCountValue, balanceValue, ownerValue]: [
        unknown,
        unknown,
        unknown,
        unknown,
        unknown,
        unknown,
      ] = await Promise.all([
        contract.getOwners().call({ from: contractAddress }),
        contract.required().call({ from: contractAddress }),
        contract.transactionCount().call({ from: contractAddress }),
        contract.getTransactionCount(true, false).call({ from: contractAddress }),
        client.trx.getBalance(contractAddress),
        address ? contract.isOwner(address).call({ from: contractAddress }) : Promise.resolve(false),
      ]);

      if (!Array.isArray(ownersValue) || ownersValue.some((owner: unknown) => typeof owner !== 'string')) {
        throw new Error('This contract did not return the expected multisig owner list.');
      }

      const owners = ownersValue.map((owner) => {
        if (typeof owner !== 'string') throw new Error('This contract returned an invalid owner address.');
        return owner;
      });

      setSnapshot({
        address: contractAddress,
        owners,
        threshold: readInteger(thresholdValue, 'threshold'),
        transactionCount: readInteger(transactionCountValue, 'transaction count'),
        pendingCount: readInteger(pendingCountValue, 'pending transaction count'),
        balance: readInteger(balanceValue, 'TRX balance'),
        connectedAddressIsOwner: ownerValue === true,
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function signAndBroadcast(transaction: Transaction) {
    if (!adapter?.connected) throw new Error('Connect a wallet that owns this multisig contract first.');
    if (chainId !== CHAIN_ID.Mainnet || adapter.address !== address) {
      throw new Error('The connected wallet or network changed. Refresh and try again.');
    }
    const signed = await adapter.signTransaction(transaction);
    const result = await client.trx.sendRawTransaction(signed);
    if (!result.result) {
      throw new Error(typeof result.message === 'string' ? result.message : 'The network rejected the transaction.');
    }
    setStatus('Transaction submitted. Refresh the contract details to verify its state.');
  }

  async function proposeWithdrawal() {
    if (!snapshot || !address) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      if (!snapshot.connectedAddressIsOwner) throw new Error('The connected wallet is not an owner of this multisig contract.');
      const amountSun = parseTrxAmount(amount);
      if (amountSun > snapshot.balance) throw new Error('The requested amount exceeds this contract’s TRX balance.');
      if (
        !window.confirm(
          `Create a multisig proposal to send ${formatSun(amountSun)} TRX from ${snapshot.address} to your connected wallet ${address}?`
        )
      ) {
        return;
      }

      const built = await client.transactionBuilder.triggerSmartContract(
        snapshot.address,
        'submitTransaction(address,uint256,bytes)',
        { feeLimit: FEE_LIMIT, callValue: 0 },
        [
          { type: 'address', value: address },
          { type: 'uint256', value: amountSun.toString() },
          { type: 'bytes', value: '0x' },
        ],
        address
      );
      if (!built.result?.result) throw new Error('Could not build the multisig withdrawal proposal.');
      await signAndBroadcast(built.transaction);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function confirmPendingTransaction() {
    if (!snapshot || !address) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      if (!snapshot.connectedAddressIsOwner) throw new Error('The connected wallet is not an owner of this multisig contract.');
      if (!/^\d+$/.test(transactionId)) throw new Error('Enter a valid numeric transaction ID.');
      const id = BigInt(transactionId);
      if (id > MAX_SAFE_AMOUNT) throw new Error('The transaction ID exceeds the safe transaction limit.');
      if (!window.confirm(`Submit confirmation for multisig transaction ${id.toString()}?`)) return;

      const built = await client.transactionBuilder.triggerSmartContract(
        snapshot.address,
        'confirmTransaction(uint256)',
        { feeLimit: FEE_LIMIT, callValue: 0 },
        [{ type: 'uint256', value: id.toString() }],
        address
      );
      if (!built.result?.result) throw new Error('Could not build the multisig confirmation.');
      await signAndBroadcast(built.transaction);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card sx={{ width: '100%', maxWidth: 1200, margin: '24px auto' }}>
      <CardContent>
        <Stack spacing={2}>
          <Typography variant="h5">MultiSigWallet contract inspector</Typography>
          <Typography color="text.secondary">
            Inspect a contract matching the supplied Solidity wallet: owners, required confirmations, pending count, and TRX balance.
            Discovery is by contract address; no network-wide contract search is performed. Contract calls use a 20 TRX maximum fee limit.
          </Typography>
          {chainId !== CHAIN_ID.Mainnet && (
            <Alert severity="warning">This inspector uses the TRON mainnet. Switch the connected wallet to Mainnet before signing.</Alert>
          )}
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
            <TextField
              fullWidth
              label="Multisig contract address"
              size="small"
              value={contractAddress}
              onChange={(event) => setContractAddress(event.target.value.trim())}
            />
            <Button variant="contained" disabled={busy || chainId !== CHAIN_ID.Mainnet} onClick={inspectContract}>
              {busy ? 'Working…' : 'Inspect'}
            </Button>
          </Stack>
          {error && <Alert severity="error">{error}</Alert>}
          {status && <Alert severity="success">{status}</Alert>}

          {snapshot && (
            <>
              <Typography sx={{ overflowWrap: 'anywhere' }}>
                Contract: {snapshot.address} <Link href={`${explorer}#/contract/${snapshot.address}`} target="_blank" rel="noreferrer">View on TronScan</Link>
              </Typography>
              <Typography>TRX balance: {formatSun(snapshot.balance)} TRX</Typography>
              <Typography>
                Required confirmations: {snapshot.threshold.toString()} · Pending proposals: {snapshot.pendingCount.toString()} · Total transactions: {snapshot.transactionCount.toString()}
              </Typography>
              <Typography variant="subtitle1">Owners</Typography>
              {snapshot.owners.map((owner) => (
                <Typography key={owner} sx={{ overflowWrap: 'anywhere' }}>{owner}</Typography>
              ))}

              {!snapshot.connectedAddressIsOwner && (
                <Alert severity="info">The connected wallet is not an owner. Only listed owners can propose or confirm transactions.</Alert>
              )}
              {snapshot.connectedAddressIsOwner && (
                <>
                  <Typography variant="subtitle1">Propose a TRX withdrawal to your connected wallet</Typography>
                  <Typography color="text.secondary">
                    The contract executes only after its configured threshold is met. A threshold of 1 may execute immediately.
                  </Typography>
                  <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                    <TextField
                      label="Amount (TRX)"
                      size="small"
                      value={amount}
                      onChange={(event) => setAmount(event.target.value)}
                    />
                    <Button disabled={busy || chainId !== CHAIN_ID.Mainnet || !adapter?.connected} onClick={proposeWithdrawal}>
                      Create withdrawal proposal
                    </Button>
                  </Stack>
                  <Typography variant="subtitle1">Confirm a pending transaction</Typography>
                  <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                    <TextField
                      label="Transaction ID"
                      size="small"
                      value={transactionId}
                      onChange={(event) => setTransactionId(event.target.value)}
                    />
                    <Button disabled={busy || chainId !== CHAIN_ID.Mainnet || !adapter?.connected} onClick={confirmPendingTransaction}>
                      Confirm transaction
                    </Button>
                  </Stack>
                </>
              )}
            </>
          )}
          {TRONGRID_API_KEY && <Typography variant="caption" color="text.secondary">Using a configured TronGrid API key.</Typography>}
        </Stack>
      </CardContent>
    </Card>
  );
}
