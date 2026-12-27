// Test doubles for MissionController: a serial link that records writes, a controller input you can poke,
// a fake clock, and a harness that wires them together. Everything goes through the public seams
// (MissionOptions.createLink / .input / .storage), so tests keep working when lib/ internals change.
//
// To add a scenario: build a harness, `await h.connectAndHeartbeat()`, drive `h.input` / `h.link`, then
// `await h.advance(ms)` to run the 20 Hz loop and the timers, and read `h.link.overrides()` / `h.link.commands()`.
import { mock } from "node:test";
import type { ControllerState } from "../../lib/gamepad.ts";
import { noController } from "../../lib/gamepad.ts";
import { MavlinkParser, MSG, type Frame } from "../../lib/mavlink.ts";
import { MissionController, type InputSource, type MissionOptions } from "../../lib/mission-controller.ts";
import type { SerialLink, SerialLinkEvents } from "../../lib/serial-link.ts";
import { concat, pixhawk } from "./pixhawk.ts";

export const RC_IGNORE = 0xffff;

/** Starts a mocked clock (setInterval, setTimeout, Date) and points performance.now at it. */
export function fakeClock(startMs = 1_000_000) {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: startMs });
  mock.method(performance, "now", () => Date.now());
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  return {
    now: () => Date.now(),
    /** Advances the clock in `step` ms slices, letting async timer callbacks finish between slices. */
    async advance(ms: number, step = 10) {
      for (let done = 0; done < ms; done += step) { mock.timers.tick(Math.min(step, ms - done)); await settle(); }
    },
    settle,
    stop() { mock.timers.reset(); mock.restoreAll(); },
  };
}

/** Records everything written to the Pixhawk; the test side can push Pixhawk bytes back. */
export class FakeLink {
  connected = false;
  info: { usbVendorId?: number; usbProductId?: number } | null = { usbVendorId: 0x1209, usbProductId: 0x5740 };
  baud = 0;
  /** every write that completed, as raw bytes */
  writes: Uint8Array[] = [];
  /** set to an Error to make the next writes fail, or "hang" to make them never finish */
  writeMode: "ok" | "hang" | Error = "ok";
  connectError: Error | null = null;
  private parser = new MavlinkParser();
  private cursor = 0;

  constructor(readonly events: SerialLinkEvents) {}

  async connect(baud: number): Promise<void> {
    if (this.connectError) throw this.connectError;
    this.connected = true; this.baud = baud;
  }
  async disconnect(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    this.events.closed();
  }
  async write(bytes: Uint8Array): Promise<void> {
    if (this.writeMode === "hang") return new Promise<void>(() => undefined);
    if (this.writeMode instanceof Error) throw this.writeMode;
    this.writes.push(bytes);
  }

  // ---- the Pixhawk's side ----
  /** Bytes arrive from the Pixhawk. */
  receive(...chunks: Uint8Array[]): void { this.events.data(concat(...chunks)); }
  /** The port disappears (cable pulled). */
  drop(reason = "device lost"): void { this.connected = false; this.events.closed(reason); }

  // ---- what the ground station sent ----
  /** All frames written so far, decoded. */
  sent(): Frame[] {
    const parser = new MavlinkParser();
    return this.writes.flatMap(w => parser.push(w));
  }
  /** Frames written since the last call to takeNew(). */
  takeNew(): Frame[] {
    const all = this.sent();
    const fresh = all.slice(this.cursor);
    this.cursor = all.length;
    return fresh;
  }
  /** RC_CHANNELS_OVERRIDE writes as [rc1..rc8] (65535 = channel left alone). */
  overrides(frames: Frame[] = this.sent()): number[][] {
    return frames.filter(f => f.id === MSG.RC_CHANNELS_OVERRIDE).map(f => {
      const padded = new Uint8Array(18); padded.set(f.payload);
      const pv = new DataView(padded.buffer);
      return Array.from({ length: 8 }, (_, i) => pv.getUint16(i * 2, true));
    });
  }
  /** COMMAND_LONG writes as { command, params[7] }. */
  commands(frames: Frame[] = this.sent()): { command: number; params: number[] }[] {
    return frames.filter(f => f.id === MSG.COMMAND_LONG).map(f => {
      const padded = new Uint8Array(33); padded.set(f.payload);
      const v = new DataView(padded.buffer);
      return { command: v.getUint16(28, true), params: Array.from({ length: 7 }, (_, i) => v.getFloat32(i * 4, true)) };
    });
  }
  count(id: number, frames: Frame[] = this.sent()): number { return frames.filter(f => f.id === id).length; }
}

/** A controller input you can set by hand. Sticks are -1..1 with forward = +1, like GamepadSource. */
export class FakeInput implements InputSource {
  state: ControllerState = { ...noController };
  private listeners = new Set<(c: ControllerState) => void>();
  latest(): ControllerState { return this.state; }
  subscribe(listener: (c: ControllerState) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** Replace the sample (merged over the current one) and notify the controller, as the gamepad poll does every frame. */
  set(patch: Partial<ControllerState>): void {
    this.state = { ...this.state, ...patch, time: performance.now() };
    for (const l of this.listeners) l(this.state);
  }
  /** Set to false to freeze the samples while latest() keeps returning the last one (a stalled frame loop, a hidden tab). */
  sampling = true;
  /** A fresh sample of the unchanged pad, like the 50 Hz poll of a connected gamepad. */
  resample(): void { if (this.sampling && this.state.connected) this.set({}); }
  plug(patch: Partial<ControllerState> = {}): void { this.set({ connected: true, id: "fake pad", ...patch }); }
  unplug(): void { this.set({ ...noController }); }
  get listenerCount(): number { return this.listeners.size; }
}

export class MemoryStorage {
  data = new Map<string, string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
  removeItem(key: string): void { this.data.delete(key); }
}

export type Harness = ReturnType<typeof harness>;

/** A MissionController wired to a fake clock, link, input and storage. Call h.stop() when done (use `scenario`). */
export function harness(options: Partial<MissionOptions> = {}) {
  const clock = fakeClock();
  const input = new FakeInput();
  const storage = new MemoryStorage();
  const links: FakeLink[] = [];
  const mission = new MissionController({
    input, storage,
    createLink: events => { const l = new FakeLink(events); links.push(l); return l as unknown as SerialLink; },
    serialAvailable: () => true,
    ...options,
  });
  mission.start();
  const h = {
    mission, input, storage, clock, links,
    get link(): FakeLink { return links[links.length - 1]; },
    get state() { return mission.getState(); },
    /** Runs the clock; while the pad is plugged in a fresh sample arrives every 20 ms (the mission refuses samples older than 250 ms). */
    async advance(ms: number, step = 10) {
      for (let done = 0; done < ms; done += step) {
        await clock.advance(Math.min(step, ms - done), step);
        if (Date.now() % 20 === 0) input.resample();
      }
    },
    settle: clock.settle,
    /** connect() then a Pixhawk heartbeat, then let the stream requests and parameter request go out and the watchdog notice. */
    async connectAndHeartbeat(hb: { armed?: boolean; customMode?: number } = {}) {
      await mission.connect();
      h.link.receive(pixhawk.heartbeat(hb));
      await clock.advance(600);
      h.link.takeNew();
    },
    /** Brings the link up with a healthy, disarmed Pixhawk and a plugged-in controller with neutral sticks, settled (wake-up window over). */
    async ready(hb: { armed?: boolean } = {}) {
      await h.connectAndHeartbeat(hb);
      input.plug();
      await h.advance(1500);   // past the 1 s wake-up window for A, and the sticks have rested
      h.link.takeNew();
    },
    stop() { mission.dispose(); clock.stop(); },
  };
  return h;
}

/** `scenario(name, fn)` = test(name, fn) with a harness that is always cleaned up. */
export function withHarness(fn: (h: Harness) => Promise<void> | void, options: Partial<MissionOptions> = {}): () => Promise<void> {
  return async () => {
    const h = harness(options);
    try { await fn(h); } finally { h.stop(); }
  };
}
