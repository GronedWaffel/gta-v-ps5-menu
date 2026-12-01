import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { connectGTA } from '../src/connection.mjs';
import { hex, u32 } from '../src/protocol.mjs';

const titleId = 'PPSA04264';
const contentId = 'UP1004-PPSA04264_00-GTAVFULLGAMEDISC';
const build = '01.011.001';
const mode = 0x5ac07e4n;
const presetInterval = 0x5abf920n;
const requestedInterval = 0x62ae31cn;
const appliedInterval = 0x5f46750n;
const networkFlag = 0x5abefb8n;
const playerRoot = 0x5abefa8n;
const frameCount = 0x61fbd24n;
const capped = 2;
const unlocked = 1;
const fingerprints = [
  [0x1a55da0n, 16, '8dbcdfd0799451b8b4ce4236a6c2aaf6b3b45d7d130273b8e13b087dae6277c9'],
  [0x34bce90n, 44, '71b256c6ceaf69fbb2b2517b8d8ca7206580d3fa7141a5e273b4c40dd2ccbd8f'],
  [0x30745e8n, 61, '2ead5b991f8ae13e4dc5f4cbbccd9bf3f517699d5a2e0cd90ac6859379d34ad2'],
  [0x1bd4790n, 20, 'aa5ecbde4a15316da2e90f958c6576d3217dd6d11cb7085d07446ecaa470f92d'],
  [0x1ae8a50n, 12, '6c053e4509d56688e8a86f0cb773a138e4860222a2540f58e3dd86fe43e3e5a7'],
];

async function read(connection, pid, address, length) {
  const result = await connection.call('memory_read', { pid, address: hex(address), length });
  const data = Buffer.from(result.hex, 'hex');
  if (data.length !== length) throw new Error('Incomplete GTA V memory read.');
  return data;
}

async function identify(connection) {
  if (connection.capabilities.firmware !== '13.60') throw new Error('This patch was built for PS5 firmware 13.60.');
  const matches = [];
  for (const process of await connection.call('processes')) {
    if (process.name !== 'eboot.bin') continue;
    const info = await connection.call('process_info', { pid: process.pid });
    if (info.titleId === titleId && info.contentId === contentId) matches.push(process.pid);
  }
  if (matches.length !== 1) throw new Error('Open the supported GTA V release and enter Story Mode.');
  const [pid] = matches;
  const maps = await connection.call('maps', { pid });
  const mapped = (address, length, permissions) => maps.some(map =>
    map.name === 'executable' && map.permissions === permissions &&
    BigInt(map.start) <= address && BigInt(map.end) >= address + BigInt(length));
  for (const [address, length, expected] of fingerprints) {
    if (!mapped(address, length, 'r-x') ||
        createHash('sha256').update(await read(connection, pid, address, length)).digest('hex') !== expected) {
      throw new Error('The executable does not match the verified GTA V ' + build + ' build.');
    }
  }
  for (const address of [mode, presetInterval, requestedInterval, appliedInterval, frameCount]) {
    if (address % 4n !== 0n || !mapped(address, 4, 'rw-')) throw new Error('Unexpected GTA V data mapping.');
  }
  if (!mapped(playerRoot, 8, 'rw-') || !mapped(networkFlag, 1, 'rw-')) {
    throw new Error('Unexpected Story Mode state mapping.');
  }
  return pid;
}

async function readCap(connection, pid) {
  const word = async address => (await read(connection, pid, address, 4)).readUInt32LE();
  return {
    fidelity: (await word(mode)) === 1,
    preset: await word(presetInterval),
    requested: await word(requestedInterval),
    applied: await word(appliedInterval),
    online: (await read(connection, pid, networkFlag, 1))[0] !== 0,
  };
}

async function requireStory(connection, pid) {
  const player = (await read(connection, pid, playerRoot, 8)).readBigUInt64LE();
  if (!player || !(await read(connection, pid, player + 8n, 8)).readBigUInt64LE()) {
    throw new Error('A Story Mode character must be loaded.');
  }
}

function requireFidelity(state, expected) {
  if (state.online || !state.fidelity || state.preset !== capped) {
    throw new Error('The patch requires offline Story Mode with Fidelity selected.');
  }
  if (state.requested !== expected) throw new Error('The requested flip interval changed.');
}

async function setIntervalChecked(connection, pid, previous, next) {
  const result = await connection.call('memory_write', {
    pid,
    address: hex(requestedInterval),
    expectedHex: u32(previous).toString('hex'),
    hex: u32(next).toString('hex'),
  });
  if (!result.verified) throw new Error('Could not verify the requested flip interval after writing.');
}

async function waitForRenderer(connection, pid, expected) {
  const stop = performance.now() + 2000;
  do {
    const state = await readCap(connection, pid);
    if (state.requested !== expected) throw new Error('The requested flip interval changed.');
    if (state.applied === expected) return;
    await setTimeout(50);
  } while (performance.now() < stop);
  throw new Error('The renderer did not apply the requested flip interval.');
}

async function measure(connection, pid, expected, signal) {
  const getFrames = async () => (await read(connection, pid, frameCount, 4)).readUInt32LE();
  const startFrame = await getFrames();
  const start = performance.now();
  let state;
  do {
    await setTimeout(200, undefined, { signal });
    state = await readCap(connection, pid);
    requireFidelity(state, expected);
    if (state.applied !== expected) throw new Error('The applied flip interval changed during measurement.');
  } while (performance.now() - start < 6000);
  const frames = ((await getFrames()) - startFrame) >>> 0;
  const seconds = (performance.now() - start) / 1000;
  if (!frames || frames > seconds * 120) throw new Error('The game did not report a usable frame count.');
  return { requested: state.requested, applied: state.applied, frames, seconds, fps: frames / seconds };
}

async function restore(connection, pid) {
  const state = await readCap(connection, pid);
  if (!state.fidelity || state.preset !== capped) return 'Graphics mode changed. The game owns the current interval.';
  if (state.requested === unlocked) await setIntervalChecked(connection, pid, unlocked, capped);
  else if (state.requested !== capped) throw new Error('The game now has an unexpected interval. It was preserved.');
  await waitForRenderer(connection, pid, capped);
  return 'Restored the stock Fidelity interval and verified renderer readback.';
}

async function run(action, host, signal) {
  let connection = await connectGTA({ host, identity: 'fidelity-60' });
  try {
    const pid = await identify(connection);
    console.log('Verified GTA V ' + titleId + ' ' + build + '.');
    if (action === 'status') {
      console.log(JSON.stringify(await readCap(connection, pid), null, 2));
      return;
    }

    await requireStory(connection, pid);
    const initial = await readCap(connection, pid);
    requireFidelity(initial, capped);
    if (initial.applied !== capped) throw new Error('Stock Fidelity must be active before starting.');
    if (action === 'test') {
      console.log('Baseline ' + JSON.stringify(await measure(connection, pid, capped, signal)));
    }

    await requireStory(connection, pid);
    requireFidelity(await readCap(connection, pid), capped);
    signal.throwIfAborted();

    let summary;
    let restoreNeeded = true;
    try {
      try {
        await setIntervalChecked(connection, pid, capped, unlocked);
      } catch (error) {
        if (error.message === 'Game memory changed; write refused.') restoreNeeded = false;
        throw error;
      }
      await waitForRenderer(connection, pid, unlocked);
      if (action === 'test') {
        console.log('Patched ' + JSON.stringify(await measure(connection, pid, unlocked, signal)));
      } else {
        console.log('Fidelity 60 is active. Keep this command running and press Ctrl+C to restore.');
        while (!signal.aborted) {
          await setTimeout(200);
          const state = await readCap(connection, pid);
          if (state.requested === capped) {
            requireFidelity(state, capped);
            await requireStory(connection, pid);
            requireFidelity(await readCap(connection, pid), capped);
            await setIntervalChecked(connection, pid, capped, unlocked);
          } else {
            requireFidelity(state, unlocked);
          }
        }
      }
    } finally {
      if (restoreNeeded) {
        try {
          summary = await restore(connection, pid);
        } catch (firstError) {
          connection.close();
          try {
            connection = await connectGTA({ host, identity: 'fidelity-60-restore' });
            if (await identify(connection) !== pid) throw new Error('GTA V restarted.');
            summary = await restore(connection, pid);
          } catch (retryError) {
            throw new AggregateError([firstError, retryError],
              'Could not verify restoration. Restart GTA V to reset its runtime interval.');
          }
        }
        console.log(summary);
      }
    }
    if (action === 'test') {
      console.log('Restored ' + JSON.stringify(await measure(connection, pid, capped, signal)));
    }
  } finally {
    connection.close();
  }
}

const [action, host] = process.argv.slice(2);
if (!['status', 'test', 'enable'].includes(action) || !host) {
  console.error('Usage: node scripts/fidelity-60.mjs <status|test|enable> <console-ip>');
  process.exitCode = 2;
} else {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGINT', abort);
  try {
    await run(action, host, controller.signal);
  } catch (error) {
    if (error.name !== 'AbortError') {
      console.error(error.message);
      process.exitCode = 1;
    }
  } finally {
    process.off('SIGINT', abort);
  }
}
