// Drives the real MissionController in Node with a fake serial link, a fake controller, a fake clock and fake
// "tab hidden" events. No hardware, no browser. Mock timers stand in for setInterval/setTimeout/Date; the
// controller's own clock (`clock`) is a plain counter so controller samples and the loop agree on time.
import "./register.mjs";
import { mock } from "node:test";
import type { ControllerState } from "../../lib/gamepad.ts";
import type { MissionController, MissionState } from "../../lib/mission-controller.ts";
import type { SerialLink } from "../../lib/serial-link.ts";

const { MissionController: Controller } = await import("../../lib/mission-controller");
const { MavlinkEncoder, MavlinkParser, MSG, MAV_CMD } = await import("../../lib/mavlink");
const { noController } = await import("../../lib/gamepad");

export type Sent = { id: number; payload: Uint8Array; command?: number; params?: number[]; channels?: number[] };

const view = (f: { payload: Uint8Array }) => new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);

export function decodeSent(id: number, payload: Uint8Array): Sent {
  const sent: Sent = { id, payload };
  const dv = view({ payload });
  if (id === MSG.COMMAND_LONG) {
    sent.params = Array.from({ length: 7 }, (_, i) => dv.getFloat32(i * 4, true));
    sent.command = dv.getUint16(28, true);
  }
  if (id === MSG.RC_CHANNELS_OVERRIDE) sent.channels = Array.from({ length: 8 }, (_, i) => dv.getUint16(i * 2, true));
  return sent;
}

export function pixhawkHeartbeat(armed: boolean): Uint8Array {
  const payload = new Uint8Array(9);
  new DataView(payload.buffer).setUint32(0, 0, true);
  payload[4] = 11; payload[5] = 3; payload[6] = armed ? 128 : 0; payload[7] = 4; payload[8] = 3;
  return new MavlinkEncoder(1, 1).encode(MSG.HEARTBEAT, payload);
}

export type Harness = {
  mc: MissionController;
  writes: Sent[];
  /** commands (COMMAND_LONG) written so far, by MAV_CMD number */
  commands(command?: number): Sent[];
  /** RC overrides that carry motor values (the disarmed idle rudder-hold frames, which leave RC1/RC3 alone, are not included) */
  overrides(): Sent[];
  /** advance the fake clock, timers and promises by `ms` in 10 ms steps */
  advance(ms: number): Promise<void>;
  /** the controller changes; `time` defaults to now, pass a stale one to simulate a frozen sample */
  pad(patch: Partial<ControllerState>): void;
  /** stop delivering samples while `latest()` keeps returning the last one: a stalled animation-frame loop, a hidden tab */
  freezeInput(): void;
  /** the pad appears and stays neutral, long enough that wake-up rules no longer apply */
  settledPad(): Promise<void>;
  heartbeat(armed: boolean): void;
  hostEvent(event: "hidden" | "pagehide"): void;
  now(): number;
  state(): MissionState;
  /** the fake link closes by itself (cable pulled) */
  closeLink(reason?: string): void;
  dispose(): void;
};

export async function makeHarness(options: { connect?: boolean } = {}): Promise<Harness> {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  let t = 0;
  let pad: ControllerState = { ...noController };
  let sampling = true;
  const listeners = new Set<(c: ControllerState) => void>();
  const hostListeners = new Set<(event: "hidden" | "pagehide") => void>();
  const writes: Sent[] = [];
  let linkEvents!: ConstructorParameters<typeof SerialLink>[0];

  class FakeLink {
    connected = false;
    info = null;
    constructor(events: ConstructorParameters<typeof SerialLink>[0]) { linkEvents = events; }
    async connect() { this.connected = true; }
    async disconnect() { this.connected = false; linkEvents.closed(); }
    async write(bytes: Uint8Array) { for (const f of new MavlinkParser().push(bytes)) writes.push(decodeSent(f.id, f.payload)); }
  }

  const mc = new Controller({
    input: { latest: () => pad, subscribe: l => { listeners.add(l); return () => { listeners.delete(l); }; } },
    storage: null,
    createLink: events => new FakeLink(events) as unknown as SerialLink,
    serialAvailable: () => true,
    clock: () => t,
    hostEvents: { subscribe: l => { hostListeners.add(l); return () => { hostListeners.delete(l); }; } },
  });
  mc.start();

  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const h: Harness = {
    mc, writes,
    commands: command => writes.filter(w => w.id === MSG.COMMAND_LONG && (command === undefined || w.command === command)),
    overrides: () => writes.filter(w => w.id === MSG.RC_CHANNELS_OVERRIDE && w.channels![0] !== 0xffff),
    async advance(ms) {
      // like requestAnimationFrame: while the pad is connected a fresh sample arrives every 20 ms, unless the input is frozen
      for (let elapsed = 0; elapsed < ms; elapsed += 10) {
        t += 10; mock.timers.tick(10);
        if (sampling && pad.connected && t % 20 === 0) h.pad({});
        await flush();
      }
    },
    freezeInput() { sampling = false; },
    pad(patch) {
      pad = { ...pad, ...patch, time: patch.time ?? t };
      for (const l of listeners) l(pad);
    },
    async settledPad() {
      h.pad({ connected: true, id: "fake" });
      await h.advance(1500);
    },
    heartbeat: armed => linkEvents.data(pixhawkHeartbeat(armed)),
    hostEvent: event => { for (const l of hostListeners) l(event); },
    now: () => t,
    state: () => mc.getState(),
    closeLink: reason => linkEvents.closed(reason ?? "device unplugged"),
    dispose: () => { mc.dispose(); mock.timers.reset(); },
  };
  if (options.connect !== false) {
    await mc.connect();
    h.heartbeat(false);
    await h.advance(20);
    writes.length = 0;
  }
  return h;
}

export { MAV_CMD, MSG };
