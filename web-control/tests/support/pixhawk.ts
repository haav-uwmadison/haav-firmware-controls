// Builds the MAVLink frames a Pixhawk (system 1, component 1) sends to the ground station, so tests can
// feed MissionController through its fake serial link. Payload layouts follow lib/mavlink.ts' decoders.
import { MavlinkEncoder, MSG, MAV_MODE_FLAG_SAFETY_ARMED } from "../../lib/mavlink.ts";

const encoder = new MavlinkEncoder(1, 1);

function bytes(length: number, write: (v: DataView, out: Uint8Array) => void): Uint8Array {
  const out = new Uint8Array(length);
  write(new DataView(out.buffer), out);
  return out;
}

export const pixhawk = {
  /** custom mode 0 = MANUAL, 4 = LOITER; type 11 = surface boat */
  heartbeat(opts: { armed?: boolean; customMode?: number; type?: number } = {}): Uint8Array {
    return encoder.encode(MSG.HEARTBEAT, bytes(9, (v, out) => {
      v.setUint32(0, opts.customMode ?? 0, true);
      out[4] = opts.type ?? 11; out[5] = 3; out[6] = 1 | (opts.armed ? MAV_MODE_FLAG_SAFETY_ARMED : 0); out[7] = 4; out[8] = 3;
    }));
  },
  commandAck(command: number, result = 0): Uint8Array {
    return encoder.encode(MSG.COMMAND_ACK, bytes(3, (v, out) => { v.setUint16(0, command, true); out[2] = result; }));
  },
  paramValue(name: string, value: number, opts: { type?: number; count?: number; index?: number } = {}): Uint8Array {
    return encoder.encode(MSG.PARAM_VALUE, bytes(25, (v, out) => {
      v.setFloat32(0, value, true); v.setUint16(4, opts.count ?? 1, true); v.setUint16(6, opts.index ?? 0, true);
      out.set(new TextEncoder().encode(name).subarray(0, 16), 8); out[24] = opts.type ?? 9;
    }));
  },
  statusText(severity: number, text: string): Uint8Array {
    return encoder.encode(MSG.STATUSTEXT, bytes(51, (_v, out) => { out[0] = severity; out.set(new TextEncoder().encode(text).subarray(0, 50), 1); }));
  },
  sysStatus(voltageMv: number, remainingPct: number): Uint8Array {
    return encoder.encode(MSG.SYS_STATUS, bytes(31, (v) => { v.setUint16(14, voltageMv, true); v.setInt8(30, remainingPct); }));
  },
  gpsRaw(fixType: number, satellites: number, lat = 0, lon = 0): Uint8Array {
    return encoder.encode(MSG.GPS_RAW_INT, bytes(30, (v, out) => { v.setInt32(8, Math.round(lat * 1e7), true); v.setInt32(12, Math.round(lon * 1e7), true); out[28] = fixType; out[29] = satellites; }));
  },
  globalPosition(lat: number, lon: number, opts: { vxCms?: number; vyCms?: number; headingCdeg?: number } = {}): Uint8Array {
    return encoder.encode(MSG.GLOBAL_POSITION_INT, bytes(28, (v) => {
      v.setInt32(4, Math.round(lat * 1e7), true); v.setInt32(8, Math.round(lon * 1e7), true);
      v.setInt16(20, opts.vxCms ?? 0, true); v.setInt16(22, opts.vyCms ?? 0, true); v.setUint16(26, opts.headingCdeg ?? 65535, true);
    }));
  },
  attitude(rollRad: number, pitchRad: number, yawRad: number, yawRateRad = 0): Uint8Array {
    return encoder.encode(MSG.ATTITUDE, bytes(28, (v) => { v.setFloat32(4, rollRad, true); v.setFloat32(8, pitchRad, true); v.setFloat32(12, yawRad, true); v.setFloat32(24, yawRateRad, true); }));
  },
};

export function concat(...chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
