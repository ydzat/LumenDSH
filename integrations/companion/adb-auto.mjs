#!/usr/bin/env node
// adb-auto: keep a working adb connection to THIS device without manual ports.
// The wireless-debugging port is random per boot, so it is discovered over mDNS
// (_adb-tls-connect._tcp) instead of being read off the screen.
//
//   node adb-auto.mjs ensure            -> prints "<ip>:<port>" on success
//   node adb-auto.mjs shell "<cmd>"     -> runs a shell command, prints output
//   node adb-auto.mjs status            -> prints target and state
import dgram from 'node:dgram';
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

const SERVICE = '_adb-tls-connect._tcp.local';
const CACHE = path.join(homedir(), '.cache', 'adb-auto');
const TARGET_FILE = path.join(CACHE, 'target');

function readName(buf, start) {
  let off = start, next = start, jumped = false, hops = 0;
  const labels = [];
  for (;;) {
    if (hops++ > 64) break;
    const len = buf[off];
    if (len === 0) { if (!jumped) next = off + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) next = off + 2;
      off = ((len & 0x3f) << 8) | buf[off + 1];
      jumped = true;
      continue;
    }
    labels.push(buf.subarray(off + 1, off + 1 + len).toString('latin1'));
    off += len + 1;
    if (!jumped) next = off;
  }
  return {name: labels.join('.'), next};
}

function buildQuery() {
  const parts = SERVICE.split('.').map(p => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, 'latin1')]));
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4);
  return Buffer.concat([header, ...parts, Buffer.from([0]), Buffer.from([0, 12, 0, 1])]);
}

export function discover(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const found = {port: 0, ip: null};
    sock.on('error', () => {});
    sock.on('message', (msg, rinfo) => {
      let qd, an, ar;
      try {
        qd = msg.readUInt16BE(4); an = msg.readUInt16BE(6); ar = msg.readUInt16BE(10);
      } catch { return; }
      let off = 12;
      try {
        for (let i = 0; i < qd; i++) off = readName(msg, off).next + 4;
        for (let i = 0; i < an + ar; i++) {
          const nm = readName(msg, off); off = nm.next;
          const type = msg.readUInt16BE(off);
          const rdlen = msg.readUInt16BE(off + 8);
          const rd = off + 10;
          if (type === 33 && rdlen >= 6) found.port = msg.readUInt16BE(rd + 4);
          if (type === 1 && rdlen === 4) found.ip = `${msg[rd]}.${msg[rd+1]}.${msg[rd+2]}.${msg[rd+3]}`;
          off = rd + rdlen;
        }
      } catch {}
      if (found.port && !found.ip) found.ip = rinfo.address;
    });
    sock.bind(0, () => {
      try { sock.send(buildQuery(), 5353, '224.0.0.251'); } catch {}
    });
    setTimeout(() => { try { sock.close(); } catch {} resolve(found); }, timeoutMs);
  });
}

const adb = (args, opts = {}) => execFileSync('adb', args, {encoding: 'utf8', ...opts});

function deviceState(target) {
  try {
    const out = adb(['devices']);
    const line = out.split('\n').find(l => l.startsWith(target)) || '';
    return line.split('\t')[1]?.trim() ?? '';
  } catch { return ''; }
}

export async function ensure({force = false} = {}) {
  if (!force) {
    try {
      const cached = readFileSync(TARGET_FILE, 'utf8').trim();
      if (cached && deviceState(cached) === 'device') return cached;
    } catch {}
  }
  const found = await discover();
  if (!found.port) throw new Error('wireless debugging not advertised on this network (enable 无线调试)');
  const target = `${found.ip}:${found.port}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try { adb(['connect', target], {stdio: ['ignore', 'pipe', 'ignore']}); } catch {}
    for (let i = 0; i < 8; i++) {
      await new Promise(r => setTimeout(r, 250));
      const state = deviceState(target);
      if (state === 'device') {
        mkdirSync(CACHE, {recursive: true});
        writeFileSync(TARGET_FILE, target + '\n', {mode: 0o600});
        return target;
      }
      if (state === 'unauthorized') throw new Error('unauthorized — accept the debugging prompt on the device');
    }
  }
  throw new Error(`could not connect to ${target}`);
}

const invokedDirectly = (() => {
  try { return import.meta.url === new URL(`file://${process.argv[1]}`).href; } catch { return false; }
})();
const [cmd, ...rest] = invokedDirectly ? process.argv.slice(2) : [];
if (cmd === 'ensure') {
  console.log(await ensure());
} else if (cmd === 'status') {
  const target = await ensure();
  console.log(`${target} ${deviceState(target)}`);
} else if (cmd === 'shell') {
  const target = await ensure();
  process.stdout.write(adb(['-s', target, 'shell', rest.join(' ')], {stdio: ['ignore', 'pipe', 'pipe']}));
} else if (cmd) {
  console.error('usage: adb-auto.mjs ensure|status|shell "<cmd>"');
  process.exit(64);
}
