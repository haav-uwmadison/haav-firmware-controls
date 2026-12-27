// A stand-in for the backend that ESC calibration drives: parameter writes are echoed like a Pixhawk's PARAM_VALUE,
// DO_SET_SERVO is ACKed, and tests can arm the boat, drop the link or press Esc.
import "./register.mjs";
import { mock } from "node:test";
import type { MissionApi } from "../../lib/mission-api.ts";
import type { MissionState } from "../../lib/mission-controller.ts";

const { initialMissionState } = await import("../../lib/mission-controller");
const { EscCalibration } = await import("../../lib/esc-calibration");
const { MAV_CMD } = await import("../../lib/mavlink");

export type EscHarness = {
  cal: InstanceType<typeof EscCalibration>;
  setParams: [string, number][];
  servoCommands: [number, number][];
  storage: Map<string, string>;
  state(): MissionState;
  patch(p: Partial<MissionState>): void;
  /** the Pixhawk's current value of a parameter */
  param(name: string): number | undefined;
  arm(): void;
  dropLink(): void;
  restoreLink(): void;
  /** Esc */
  panic(): void;
  advance(ms: number): Promise<void>;
  dispose(): void;
  /** parameter writes after the first `count` go unanswered, as on a dead radio; `null` answers everything again */
  muteAfter(count: number | null): void;
};

export function makeEscHarness(): EscHarness {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const byName: Record<string, { name: string; value: number; type: number; index: number }> = {
    SERVO1_FUNCTION: { name: "SERVO1_FUNCTION", value: 73, type: 2, index: 0 },
    SERVO3_FUNCTION: { name: "SERVO3_FUNCTION", value: 74, type: 2, index: 1 },
    SERVO6_FUNCTION: { name: "SERVO6_FUNCTION", value: 26, type: 2, index: 2 },
  };
  let state: MissionState = {
    ...initialMissionState, connected: true, linkPhase: "heartbeat",
    telemetry: { ...initialMissionState.telemetry, armed: false },
    params: { byName: { ...byName }, count: 3, received: 3, loading: false, updatedAt: 1 },
  };
  let muteAfter: number | null = null;
  const listeners = new Set<() => void>();
  const panicListeners = new Set<() => void>();
  const setParams: [string, number][] = [];
  const servoCommands: [number, number][] = [];
  const set = (p: Partial<MissionState>) => { state = { ...state, ...p }; for (const l of listeners) l(); };

  const api = {
    getState: () => state,
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    onPanic: (l: () => void) => { panicListeners.add(l); return () => { panicListeners.delete(l); }; },
    setParam: (name: string, value: number) => {
      setParams.push([name, value]);
      if ((muteAfter !== null && setParams.length > muteAfter) || !state.connected) return;
      const old = state.params.byName[name];
      set({ params: { ...state.params, byName: { ...state.params.byName, [name]: { ...old, name, value } } } });
    },
    sendCommand: (command: number, params: number[] = []) => {
      if (command !== MAV_CMD.DO_SET_SERVO || !state.connected) return;
      servoCommands.push([params[0], params[1]]);
      set({ lastAck: { command, result: 0, seq: (state.lastAck?.seq ?? 0) + 1 } });
    },
  } as unknown as MissionApi;

  const storage = new Map<string, string>();
  const cal = new EscCalibration(api, { getItem: k => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v); }, removeItem: k => { storage.delete(k); } });
  cal.hydrate();
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  return {
    cal, setParams, servoCommands, storage,
    state: () => state,
    patch: set,
    param: name => state.params.byName[name]?.value,
    arm: () => set({ telemetry: { ...state.telemetry, armed: true } }),
    dropLink: () => set({ connected: false, linkPhase: "disconnected" }),
    restoreLink: () => set({ connected: true, linkPhase: "heartbeat" }),
    panic: () => { for (const l of panicListeners) l(); },
    async advance(ms) { for (let e = 0; e < ms; e += 25) { mock.timers.tick(25); await flush(); } },
    dispose: () => { cal.dispose(); mock.timers.reset(); },
    muteAfter: count => { muteAfter = count; },
  };
}
