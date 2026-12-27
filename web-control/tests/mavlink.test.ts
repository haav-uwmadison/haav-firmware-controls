// Tests for lib/mavlink.ts: the frame parser (resync, CRC, v1/v2, signed frames), the encoder, the decoders
// and the message builders. The "golden" frames are real bytes recorded from the boat's Pixhawk (ArduPilot
// Rover, MAVLink v2); the encoder is checked against bytes produced by the reference C library (see
// tests/mavlink-golden.ts), so a mistake in this file's CRC or framing cannot hide behind itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ackResults, build, crc16, decodeAttitude, decodeCommandAck, decodeGlobalPositionInt, decodeGpsRawInt, decodeHeartbeat, decodeParamValue, decodeStatusText, decodeSysStatus,
  MAV_CMD, MavlinkEncoder, MavlinkParser, messageNames, MSG, RC_CHANNEL_IGNORE, type Frame,
} from "../lib/mavlink.ts";
import { crcExtra } from "../lib/mavlink-crc.ts";
import { golden } from "./mavlink-golden.ts";
import { concat, pixhawk } from "./support/pixhawk.ts";

const hex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");

// Real frames from a Pixhawk 6C running Rover-Boat (system 1, component 1).
const REAL = {
  heartbeat: hex("fd090000110101000000040000000b030105035a2b"),
  sysStatus: hex("fd1f0000da01010100002fdc30132f8000122f8110133400a1552b000000000000000000000000006320a2"),
  attitude: hex("fd1c0000d701011e0000bc350000abeba83c454a8c3d64dc90bd8ced23bba19ea73ab54d24ba784c"),
  globalPosition: hex("fd1c0000d80101210000bc3500000000000000000000cafeffff56fffffffffffcff03000b8b37cc"),
  paramValue: hex("fd1900000f0101160000001a2d479203ffff535441545f52554e54494d4500000000062858"),
  statusText: hex("fd1c0000120101fd00000647505320313a20752d626c6f7820736176696e6720636f6e666967e68a"),
  commandAck: hex("fd0a00005501014d00009a01040000000000ffe6661d"),
};

function parseAll(...chunks: Uint8Array[]): { frames: Frame[]; parser: MavlinkParser } {
  const parser = new MavlinkParser();
  return { frames: chunks.flatMap(c => parser.push(c)), parser };
}

// ---- CRC ----------------------------------------------------------------------------------------

test("crc16 is CRC-16/MCRF4XX: the standard check value for '123456789' is 0x6f91", () => {
  assert.equal(crc16(Buffer.from("123456789")), 0x6f91);
  assert.equal(crc16([]), 0xffff);
});

test("crcExtra table has the entries the boat depends on (values from the MAVLink dialect)", () => {
  const expected: Record<string, [number, number]> = { HEARTBEAT: [0, 50], SYS_STATUS: [1, 124], PARAM_REQUEST_LIST: [21, 159], PARAM_VALUE: [22, 220], PARAM_SET: [23, 168], GPS_RAW_INT: [24, 24], ATTITUDE: [30, 39], GLOBAL_POSITION_INT: [33, 104], RC_CHANNELS_OVERRIDE: [70, 124], COMMAND_LONG: [76, 152], COMMAND_ACK: [77, 143], STATUSTEXT: [253, 83] };
  for (const [name, [id, extra]] of Object.entries(expected)) { assert.equal(crcExtra[id], extra, name); assert.equal(messageNames[id], name); }
});

// ---- parser: real frames --------------------------------------------------------------------------

test("parser decodes real recorded frames (v2, CRC verified)", () => {
  const { frames, parser } = parseAll(REAL.heartbeat, REAL.sysStatus, REAL.attitude, REAL.globalPosition, REAL.paramValue, REAL.statusText, REAL.commandAck);
  assert.deepEqual(frames.map(f => f.id), [MSG.HEARTBEAT, MSG.SYS_STATUS, MSG.ATTITUDE, MSG.GLOBAL_POSITION_INT, MSG.PARAM_VALUE, MSG.STATUSTEXT, MSG.COMMAND_ACK]);
  assert.ok(frames.every(f => f.sysId === 1 && f.compId === 1));
  assert.equal(parser.badCrc, 0);
  assert.deepEqual(frames.map(f => f.seq), [0x11, 0xda, 0xd7, 0xd8, 0x0f, 0x12, 0x55]);
});

test("real frames decode to sensible values", () => {
  const [hb, sys, att, pos, param, text, ack] = parseAll(REAL.heartbeat, REAL.sysStatus, REAL.attitude, REAL.globalPosition, REAL.paramValue, REAL.statusText, REAL.commandAck).frames;
  assert.deepEqual(decodeHeartbeat(hb.payload), { customMode: 4, type: 11, autopilot: 3, baseMode: 1, systemStatus: 5, armed: false });   // Rover mode 4 = LOITER, type 11 = surface boat
  const s = decodeSysStatus(sys.payload);
  assert.ok(s.voltageMv > 0 && s.voltageMv < 30000, `voltage ${s.voltageMv}`);
  const a = decodeAttitude(att.payload);
  assert.ok(Math.abs(a.rollDeg) < 90 && Math.abs(a.pitchDeg) < 90 && a.yawDeg >= 0 && a.yawDeg < 360);
  const g = decodeGlobalPositionInt(pos.payload);
  assert.deepEqual({ lat: g.lat, lon: g.lon }, { lat: 0, lon: 0 });   // this recording has no fix yet
  assert.ok(g.speedMps < 0.1 && g.headingDeg === 355.95);
  assert.equal(decodeParamValue(param.payload).name, "STAT_RUNTIME");
  assert.deepEqual(decodeStatusText(text.payload), { severity: 6, text: "GPS 1: u-blox saving config" });
  assert.deepEqual(decodeCommandAck(ack.payload), { command: 410, result: 4 });
});

test("parser: v2 payloads with trailing zeros removed decode through the zero-padded view", () => {
  const { frames } = parseAll(REAL.heartbeat);
  assert.equal(frames[0].payload.length, 9);            // heartbeat is full length
  const trimmed = pixhawk.heartbeat();                  // ends in non-zero bytes
  const hbZero = new MavlinkEncoder(1, 1).encode(MSG.HEARTBEAT, new Uint8Array(9));   // all zero: v2 keeps one byte
  const { frames: f2 } = parseAll(trimmed, hbZero);
  assert.equal(f2[1].payload.length, 1);
  assert.deepEqual(decodeHeartbeat(f2[1].payload), { customMode: 0, type: 0, autopilot: 0, baseMode: 0, systemStatus: 0, armed: false });
});

// ---- parser: framing, resync, errors --------------------------------------------------------------

test("parser: a frame split across any number of chunks is delivered once, when complete", () => {
  const parser = new MavlinkParser();
  const out: Frame[] = [];
  for (const byte of REAL.sysStatus) out.push(...parser.push(Uint8Array.of(byte)));
  assert.equal(out.length, 1);
  assert.equal(out[0].id, MSG.SYS_STATUS);
  const again = new MavlinkParser();
  const head = REAL.sysStatus.subarray(0, 12), tail = REAL.sysStatus.subarray(12);
  assert.deepEqual(again.push(head), []);
  assert.equal(again.push(tail).length, 1);
});

test("parser: leading garbage and garbage between frames is skipped", () => {
  const noise = Uint8Array.of(1, 2, 3, 0x55, 0xaa, 0x00);
  const { frames, parser } = parseAll(concat(noise, REAL.heartbeat, noise, REAL.attitude, noise));
  assert.deepEqual(frames.map(f => f.id), [MSG.HEARTBEAT, MSG.ATTITUDE]);
  assert.equal(parser.badCrc, 0);
});

test("parser: a corrupted frame is rejected, counted in badCrc, and the next good frame still arrives", () => {
  const bad = REAL.sysStatus.slice();
  bad[20] ^= 0xff;                                       // flip payload bits: CRC no longer matches
  const { frames, parser } = parseAll(concat(bad, REAL.heartbeat));
  assert.deepEqual(frames.map(f => f.id), [MSG.HEARTBEAT]);
  assert.ok(parser.badCrc >= 1);
});

test("parser: a false start byte (0xfd inside noise) does not swallow the real frame that follows", () => {
  // 0xfd claims a 200-byte payload, which would eat the following frames if resync were wrong
  const fake = Uint8Array.of(0xfd, 200, 0, 0, 0, 1, 1, 0, 0, 0);
  const { frames } = parseAll(concat(fake, new Uint8Array(210), REAL.heartbeat, REAL.heartbeat));
  assert.ok(frames.length >= 1 && frames.every(f => f.id === MSG.HEARTBEAT));
});

test("parser: a frame with an unknown message id is treated as a false sync and dropped", () => {
  const frame = new MavlinkEncoder(1, 1).encode(MSG.HEARTBEAT, new Uint8Array(9).fill(1));
  frame[7] = 0xee; frame[8] = 0xee;                      // id 0xeeee is not in the dialect table
  const { frames, parser } = parseAll(concat(frame, REAL.heartbeat));
  assert.deepEqual(frames.map(f => f.id), [MSG.HEARTBEAT]);
  assert.ok(parser.badCrc >= 1);
});

test("parser: a signed v2 frame is accepted and its 13-byte signature is consumed", () => {
  // Build a signed frame by hand: incompat flag 1, signature appended after the CRC. The signature is not verified (the boat does not sign).
  const unsigned = new MavlinkEncoder(1, 1).encode(MSG.COMMAND_ACK, Uint8Array.of(0x4d, 0x01, 0));
  const body = unsigned.slice(0, unsigned.length - 2);
  body[2] = 1;                                           // MAVLINK_IFLAG_SIGNED
  let crc = 0xffff;
  const acc = (b: number) => { let t = (b ^ (crc & 0xff)) & 0xff; t = (t ^ (t << 4)) & 0xff; crc = ((crc >> 8) ^ (t << 8) ^ (t << 3) ^ (t >> 4)) & 0xffff; };
  for (let i = 1; i < body.length; i++) acc(body[i]);
  acc(crcExtra[MSG.COMMAND_ACK]);
  const signature = new Uint8Array(13).fill(0x5a);
  const signed = concat(body, Uint8Array.of(crc & 0xff, crc >> 8), signature);
  const { frames } = parseAll(concat(signed, REAL.heartbeat));
  assert.deepEqual(frames.map(f => f.id), [MSG.COMMAND_ACK, MSG.HEARTBEAT]);
});

test("parser: MAVLink v1 frames (0xfe) are parsed", () => {
  // v1 HEARTBEAT: magic, len 9, seq, sys, comp, msgid, payload(9), crc
  const payload = Uint8Array.of(4, 0, 0, 0, 11, 3, 1, 5, 3);
  const head = Uint8Array.of(0xfe, 9, 7, 1, 1, 0);
  let crc = 0xffff;
  const acc = (b: number) => { let t = (b ^ (crc & 0xff)) & 0xff; t = (t ^ (t << 4)) & 0xff; crc = ((crc >> 8) ^ (t << 8) ^ (t << 3) ^ (t >> 4)) & 0xffff; };
  for (const b of head.subarray(1)) acc(b);
  for (const b of payload) acc(b);
  acc(crcExtra[0]);
  const { frames } = parseAll(concat(head, payload, Uint8Array.of(crc & 0xff, crc >> 8)));
  assert.equal(frames.length, 1);
  assert.deepEqual({ id: frames[0].id, seq: frames[0].seq, sysId: frames[0].sysId, compId: frames[0].compId }, { id: 0, seq: 7, sysId: 1, compId: 1 });
  assert.equal(decodeHeartbeat(frames[0].payload).customMode, 4);
});

test("parser: many frames in one chunk, and a large stream, come out in order", () => {
  const frames = Array.from({ length: 200 }, (_, i) => pixhawk.paramValue(`P${i}`, i, { count: 200, index: i }));
  const { frames: out, parser } = parseAll(concat(...frames));
  assert.equal(out.length, 200);
  assert.deepEqual(out.map(f => decodeParamValue(f.payload).index), Array.from({ length: 200 }, (_, i) => i));
  assert.equal(parser.badCrc, 0);
});

// ---- encoder --------------------------------------------------------------------------------------

test("encoder: frame layout, running sequence number wrapping at 256, and trailing-zero trimming", () => {
  const enc = new MavlinkEncoder(255, 190);
  const first = enc.encode(MSG.COMMAND_LONG, build.commandLong(1, 1, MAV_CMD.COMPONENT_ARM_DISARM, [1]));
  assert.equal(first[0], 0xfd);
  assert.equal(first[2] | first[3], 0);                  // no incompat/compat flags
  assert.equal(first[4], 0);                             // first sequence number
  assert.deepEqual([first[5], first[6]], [255, 190]);
  assert.deepEqual([first[7], first[8], first[9]], [76, 0, 0]);
  assert.equal(first.length, 10 + first[1] + 2);
  assert.ok(first[1] < 33, "trailing zero bytes of the 33-byte payload are trimmed");
  for (let i = 1; i < 256; i++) enc.encode(MSG.HEARTBEAT, build.gcsHeartbeat());
  assert.equal(enc.encode(MSG.HEARTBEAT, build.gcsHeartbeat())[4], 0);   // wrapped
  assert.equal(new MavlinkEncoder().sysId, 255);
  assert.equal(new MavlinkEncoder().compId, 190);
});

test("encoder: at least one payload byte is kept even when the whole payload is zero", () => {
  const frame = new MavlinkEncoder(1, 1).encode(MSG.HEARTBEAT, new Uint8Array(9));
  assert.equal(frame[1], 1);
});

test("encoder: refuses a message id with no CRC_EXTRA", () => {
  assert.throws(() => new MavlinkEncoder().encode(65000, Uint8Array.of(1)), /No CRC_EXTRA/);
});

test("encoder output parses back to the same message (round trip for every builder)", () => {
  const enc = new MavlinkEncoder(255, 190);
  const cases: [number, Uint8Array][] = [
    [MSG.HEARTBEAT, build.gcsHeartbeat()],
    [MSG.PARAM_REQUEST_LIST, build.paramRequestList(1, 1)],
    [MSG.PARAM_REQUEST_READ, build.paramRequestRead(1, 1, 321)],
    [MSG.PARAM_SET, build.paramSet(1, 1, "FS_ACTION", 2, 2)],
    [MSG.COMMAND_LONG, build.commandLong(1, 1, MAV_CMD.DO_SET_MODE, [1, 0])],
    [MSG.RC_CHANNELS_OVERRIDE, build.rcChannelsOverride(1, 1, [1750, RC_CHANNEL_IGNORE, 1250, RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE, 1500])],
  ];
  const { frames, parser } = parseAll(...cases.map(([id, payload]) => enc.encode(id, payload)));
  assert.equal(parser.badCrc, 0);
  assert.deepEqual(frames.map(f => f.id), cases.map(c => c[0]));
  assert.ok(frames.every(f => f.sysId === 255 && f.compId === 190));
  // trailing zeros are trimmed on the wire, so compare after padding back out
  frames.forEach((f, i) => { const padded = new Uint8Array(cases[i][1].length); padded.set(f.payload); assert.deepEqual(padded, cases[i][1]); });
});

for (const g of golden) {
  test(`encoder matches the reference C library byte for byte: ${g.name}`, () => {
    const enc = new MavlinkEncoder(255, 190);
    for (let i = 0; i < g.seq; i++) enc.encode(MSG.HEARTBEAT, build.gcsHeartbeat());   // advance to the sequence number the C frame used
    assert.equal(toHex(enc.encode(g.id, g.payload())), g.hex);
  });
}

// ---- builders -------------------------------------------------------------------------------------

test("build.commandLong: seven float params, command id, target, zero confirmation", () => {
  const p = build.commandLong(1, 1, 400, [1, 21196]);
  const v = new DataView(p.buffer);
  assert.equal(p.length, 33);
  assert.equal(v.getFloat32(0, true), 1);
  assert.equal(v.getFloat32(4, true), 21196);
  assert.equal(v.getFloat32(8, true), 0);
  assert.equal(v.getUint16(28, true), 400);
  assert.deepEqual([p[30], p[31], p[32]], [1, 1, 0]);
  assert.equal(build.commandLong(1, 1, 400).length, 33);                       // params default to none
  assert.equal(new DataView(build.commandLong(1, 1, 1, [1, 2, 3, 4, 5, 6, 7, 8]).buffer).getFloat32(24, true), 7);   // an eighth param is ignored
});

test("build.rcChannelsOverride: eight channels, missing ones are ignored (0xffff), targets at the end", () => {
  const p = build.rcChannelsOverride(1, 1, [1500, 1600]);
  const v = new DataView(p.buffer);
  assert.equal(v.getUint16(0, true), 1500);
  assert.equal(v.getUint16(2, true), 1600);
  for (let i = 2; i < 8; i++) assert.equal(v.getUint16(i * 2, true), RC_CHANNEL_IGNORE);
  assert.deepEqual([p[16], p[17]], [1, 1]);
});

test("build.paramSet: float value, targets, 16-byte zero-padded name (truncated beyond 16), type byte", () => {
  const p = build.paramSet(1, 1, "FS_GCS_TIMEOUT_EXTRA_LONG", 5, 9);
  const v = new DataView(p.buffer);
  assert.equal(v.getFloat32(0, true), 5);
  assert.deepEqual([p[4], p[5]], [1, 1]);
  assert.equal(new TextDecoder().decode(p.subarray(6, 22)), "FS_GCS_TIMEOUT_E");
  assert.equal(p[22], 9);
  const short = build.paramSet(1, 1, "FS_ACTION", 2, 2);
  assert.deepEqual(Array.from(short.subarray(15, 22)), [0, 0, 0, 0, 0, 0, 0]);
});

test("build.paramRequestRead carries the index as a signed 16-bit value; paramRequestList is just the target", () => {
  assert.equal(new DataView(build.paramRequestRead(1, 1, 321).buffer).getInt16(0, true), 321);
  assert.deepEqual(Array.from(build.paramRequestList(1, 1)), [1, 1]);
});

test("build.gcsHeartbeat: MAV_TYPE_GCS, no autopilot, MAV_STATE_ACTIVE", () => {
  assert.deepEqual(Array.from(build.gcsHeartbeat()), [0, 0, 0, 0, 6, 8, 0, 4, 3]);
});

// ---- decoders -------------------------------------------------------------------------------------

test("decodeHeartbeat: armed comes from the safety-armed bit of base_mode", () => {
  assert.equal(decodeHeartbeat(pixhawk.heartbeat({ armed: true }).subarray(10, 19)).armed, true);
  assert.equal(decodeHeartbeat(parseAll(pixhawk.heartbeat({ armed: true, customMode: 6 })).frames[0].payload).customMode, 6);
  assert.equal(decodeHeartbeat(parseAll(pixhawk.heartbeat({ armed: false })).frames[0].payload).armed, false);
});

test("decodeSysStatus, decodeGpsRawInt, decodeGlobalPositionInt, decodeAttitude convert units", () => {
  const f = (frame: Uint8Array) => parseAll(frame).frames[0].payload;
  assert.deepEqual(decodeSysStatus(f(pixhawk.sysStatus(12600, 87))), { voltageMv: 12600, currentCa: 0, batteryRemaining: 87 });
  assert.equal(decodeSysStatus(f(pixhawk.sysStatus(12600, -1))).batteryRemaining, -1);
  assert.deepEqual(decodeGpsRawInt(f(pixhawk.gpsRaw(3, 11, 43.0766, -89.4125))), { fixType: 3, satellites: 11, lat: 43.0766, lon: -89.4125 });
  const g = decodeGlobalPositionInt(f(pixhawk.globalPosition(43.0766, -89.4125, { vxCms: 300, vyCms: 400, headingCdeg: 9000 })));
  assert.equal(g.speedMps, 5); assert.equal(g.headingDeg, 90); assert.equal(g.lat, 43.0766);
  assert.equal(decodeGlobalPositionInt(f(pixhawk.globalPosition(1, 1))).headingDeg, null);   // 65535 = unknown
  const a = decodeAttitude(f(pixhawk.attitude(Math.PI / 6, -Math.PI / 12, -Math.PI / 2, 0.5)));
  assert.ok(Math.abs(a.rollDeg - 30) < 1e-4 && Math.abs(a.pitchDeg + 15) < 1e-4);
  assert.ok(Math.abs(a.yawDeg - 270) < 1e-4, `yaw wraps negative angles into 0..360, got ${a.yawDeg}`);
  assert.ok(Math.abs(a.yawRateDps - (0.5 * 180) / Math.PI) < 1e-4);
});

test("decodeParamValue and decodeStatusText stop at the first NUL and read a full 16/50 byte field without one", () => {
  const f = (frame: Uint8Array) => parseAll(frame).frames[0].payload;
  assert.deepEqual(decodeParamValue(f(pixhawk.paramValue("FS_ACTION", 2, { type: 2, count: 80, index: 12 }))), { name: "FS_ACTION", value: 2, type: 2, count: 80, index: 12 });
  assert.equal(decodeParamValue(f(pixhawk.paramValue("SERVO12_FUNCTION__", 1))).name, "SERVO12_FUNCTION");   // 16 chars, no terminator
  assert.deepEqual(decodeStatusText(f(pixhawk.statusText(4, "PreArm: Compass not calibrated"))), { severity: 4, text: "PreArm: Compass not calibrated" });
  assert.equal(decodeStatusText(f(pixhawk.statusText(6, "x".repeat(50)))).text.length, 50);
});

test("ackResults names every MAV_RESULT the dashboard shows", () => {
  assert.deepEqual(Object.values(ackResults), ["ACCEPTED", "TEMPORARILY_REJECTED", "DENIED", "UNSUPPORTED", "FAILED", "IN_PROGRESS", "CANCELLED"]);
});
